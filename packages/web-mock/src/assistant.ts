// Mock parity for the read-only Assistant (UI-P1-003 wave 8, design/ui-redesign-2026-12/BUILD-PLAN.md "Wave 8 — assistant
// design"): GET /mt/assistant/status, GET|PUT /mt/assistant/settings, the thread routes and POST /mt/assistant/ask.
//
// KEPT OUT OF handlers.ts ON PURPOSE (like express-remediation.ts): these routes answer only under /mt/assistant and every
// other request falls through to `handle`. The answer is a DETERMINISTIC stub — no model is called. It names the records it
// "read" and respects the asker's role the way the real tool layer does: a record the role may not see is listed as
// "not read: your role does not see this", never read by another route.
//
// Threads are private to the person who started them: the mock identifies a person by the role switcher (one user per
// role), so each role has its own thread list. Usage is counted for the whole organisation, as the real quota is.
import {
  ASSISTANT_LIMITS, ASSISTANT_PAGE_TOPICS, ASSISTANT_QUESTION_MAX_CHARS, ASSISTANT_SETTINGS_DEFAULTS, ASSISTANT_SOURCES, ASSISTANT_TITLE_MAX_CHARS,
  type AssistantActionV1, type AssistantMessageV1, type AssistantSettingsV1, type AssistantSourceReadV1, type AssistantSourceV1,
  type AssistantStatusV1, type AssistantThreadSummaryV1, type AssistantThreadV1, type AssistantTopicV1,
} from '@idlezero/contracts';
import type { MockResult } from './handlers';
import { db } from './data';
import { getRole, type Role } from './roles';
import { getScenario } from './scenarios';

const ok = (body: unknown): MockResult => ({ status: 200, body });
const err = (status: number, message: string): MockResult => ({ status, body: { error: message, message } });
const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const month = () => new Date().toISOString().slice(0, 7);

/** The roles each source's existing read route allows (BUILD-PLAN: box operations, organisation audit and cost history are
 *  for the oversight / finance roles only; the rest is any member). */
const SOURCE_ROLES: Partial<Record<AssistantSourceV1, Role[]>> = {
  'box-operations': ['admin', 'auditor'],
  'org-audit': ['admin', 'auditor'],
  'cost-history': ['admin', 'finops', 'auditor'],
};
const roleMaySee = (source: AssistantSourceV1, role: Role) => (SOURCE_ROLES[source] ?? null)?.includes(role) ?? true;

/** What leaves the platform when a question is asked — shown before an admin turns the assistant on. */
export const MOCK_EGRESS_STATEMENT =
  'When someone asks a question, the question and the records the assistant reads to answer it (machine state and history, ' +
  'stop causes, eviction history and notifications; operations, organisation audit and cost history only for roles that may ' +
  'see them) are sent to the AI provider to write the answer. The provider does not use them for training. Passwords, keys ' +
  'and other secrets are removed before anything is sent. Chats are kept for the retention period you set, then deleted.';

/** A stored answer remembers which roles may see it (the highest role of the sources it used, BUILD-PLAN Codex re-review B1). */
type StoredMessage = AssistantMessageV1 & { roles?: Role[] };
interface StoredThread {
  id: string;
  title: string;
  topic: AssistantTopicV1 | null;
  updatedAt: string;
  messages: StoredMessage[];
}

let settings: AssistantSettingsV1 = { ...ASSISTANT_SETTINGS_DEFAULTS, enabled: true, sources: [...ASSISTANT_SOURCES] };
let used = 38;
let threads: Partial<Record<Role, StoredThread[]>> = {};
let seq = 0;
/** The scenario the store was last seeded for: switching to 'assistant-off' / 'assistant-limit' re-seeds it once, so the
 *  admin can still turn the assistant on (or raise the limit) inside that scenario and see it work. */
let seededFor: string | null = null;

function syncScenario(): void {
  const sc = getScenario();
  if (seededFor === sc) return;
  seededFor = sc;
  settings = { ...ASSISTANT_SETTINGS_DEFAULTS, enabled: sc !== 'assistant-off', sources: [...ASSISTANT_SOURCES] };
  used = sc === 'assistant-limit' ? settings.monthlyQuestionLimit : 38;
}

export function resetAssistantMock(): void {
  seededFor = null;
  threads = {};
  seq = 0;
  syncScenario();
}

const vmName = (vmId: string) => db.vms.find((v) => v.id === vmId)?.name ?? null;
const read = (source: AssistantSourceV1, target: string | null, role: Role, note?: string): AssistantSourceReadV1 => {
  if (!settings.sources.includes(source)) return { source, target, status: 'not-read-off', note: 'turned off in Assistant settings' };
  if (!roleMaySee(source, role)) return { source, target, status: 'not-read-role', note: 'your role does not see this' };
  return { source, target, status: 'read', ...(note ? { note } : {}) };
};
/** The roles that may see an answer: those that may see EVERY source it read. */
const answerRoles = (sources: AssistantSourceReadV1[]): Role[] | undefined => {
  const restricted = sources.filter((s) => s.status === 'read' && SOURCE_ROLES[s.source]).map((s) => SOURCE_ROLES[s.source]!);
  if (restricted.length === 0) return undefined;
  return (['admin', 'operator', 'finops', 'auditor'] as Role[]).filter((r) => restricted.every((roles) => roles.includes(r)));
};
const canPower = (role: Role) => role === 'admin' || role === 'operator';

/** The seeded chats (the approved Mock 2 thread list, in English), built for one person so their sources follow the role. */
function seed(role: Role): StoredThread[] {
  const blocked = db.vms.find((v) => v.id === 'vm3');
  const t1Sources = [read('stop-causes', blocked?.name ?? null, role), read('vm-audit', blocked?.name ?? null, role),
    read('vm-activity-log', blocked?.name ?? null, role, 'read live with your organisation’s Azure account')];
  const t1Follow = [read('notifications', null, role), read('eviction-history', null, role), read('org-audit', null, role)];
  // Asked when this person still had a cost role: for someone whose role no longer covers cost history (the operator demo),
  // the answer and its preview are hidden — "some earlier answers are hidden because your role changed".
  const costSources = [read('cost-history', null, 'finops'), read('vm-audit', 'ondemand-build-agent', 'finops')];
  const msg = (author: 'user' | 'assistant', text: string, minutesAgo: number, extra: Partial<StoredMessage> = {}): StoredMessage =>
    ({ id: `m${++seq}`, author, text, at: at(minutesAgo), ...extra });
  const resize: AssistantActionV1[] = role === 'admin' ? [{ kind: 'resize', vmId: 'vm3', label: 'Try another size…' }] : [];
  return [
    { id: `th-${role}-1`, title: 'Why did spot-blocked not start?', topic: { kind: 'vm', vmId: 'vm3' }, updatedAt: at(6), messages: [
      msg('user', 'Why did spot-blocked not start?', 9),
      msg('assistant', 'The spot price for this size in East US is above the maximum price set on the machine ($0.20/h), so Azure would not start it. ' +
        'It tried 6 times. Spot capacity and your quota are not the problem.', 9, { sources: t1Sources, actions: resize, roles: answerRoles(t1Sources) }),
      msg('user', 'Are there any other errors in the records?', 6),
      msg('assistant', 'No other errors in the last 24 hours. spot-recovering was evicted a few minutes ago (Azure took the machine back); that is a separate event from the price limit.',
        6, { sources: t1Follow, roles: answerRoles(t1Follow) }),
    ] },
    { id: `th-${role}-2`, title: 'Why did the cost go up this month?', topic: { kind: 'page', page: 'cost' }, updatedAt: at(60 * 24), messages: [
      msg('user', 'Why did the cost go up this month?', 60 * 24 + 2),
      msg('assistant', 'Billed cost is $38 higher than last month. $31 of it is ondemand-build-agent: it ran on-demand for 6 days and never slept. ' +
        'The other $7 is disk and public IP of sleeping machines. Network traffic is not in this figure.', 60 * 24,
      { sources: costSources, actions: [{ kind: 'open-page', page: 'cost', label: 'Open Cost' }], roles: answerRoles(costSources) }),
    ] },
    { id: `th-${role}-3`, title: 'Which machine should I use for my project?', topic: { kind: 'page', page: 'create' }, updatedAt: at(60 * 24 * 3), messages: [
      msg('user', 'Which machine should I use for my project?', 60 * 24 * 3 + 5),
      msg('assistant', 'Tell me what you will run and I can help, for example "a web app with Postgres for a team of five".', 60 * 24 * 3 + 4, { sources: [] }),
      msg('user', 'A Node.js API with Postgres, test environment', 60 * 24 * 3 + 1),
      msg('assistant', 'For a test environment I would start with 4 CPUs, 16 GB and a separate data disk for the Postgres data, as a spot machine on a schedule.',
        60 * 24 * 3, { sources: [], actions: role === 'admin' ? [{ kind: 'open-create', label: 'Open the wizard' }] : [] }),
    ] },
  ];
}

function store(): StoredThread[] {
  syncScenario();
  const role = getRole();
  if (!threads[role]) threads[role] = seed(role);
  return threads[role]!;
}

const visible = (m: StoredMessage, role: Role) => !m.roles || m.roles.includes(role);
const strip = ({ roles: _roles, ...m }: StoredMessage): AssistantMessageV1 => m;

function summary(t: StoredThread, role: Role): AssistantThreadSummaryV1 {
  const lastAnswer = [...t.messages].reverse().find((m) => m.author === 'assistant');
  const preview = lastAnswer && visible(lastAnswer, role) ? lastAnswer.text.split('\n')[0] : null;
  return {
    id: t.id, title: t.title, topic: t.topic, updatedAt: t.updatedAt,
    topicLabel: t.topic?.kind === 'vm' ? vmName(t.topic.vmId) : null,
    preview,
  };
}
function full(t: StoredThread, role: Role): AssistantThreadV1 {
  const shown = t.messages.filter((m) => visible(m, role));
  return { ...summary(t, role), messages: shown.map(strip), hiddenCount: t.messages.length - shown.length };
}

function status(): AssistantStatusV1 {
  syncScenario();
  return { enabled: settings.enabled, usage: { month: month(), used, limit: settings.monthlyQuestionLimit }, egressStatement: MOCK_EGRESS_STATEMENT };
}

const isInt = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
function settingsRefusal(body: unknown): string | null {
  const b = body as Partial<AssistantSettingsV1> | null;
  if (!b || typeof b !== 'object') return 'settings body required';
  if (typeof b.enabled !== 'boolean') return 'enabled must be true or false';
  if (!Array.isArray(b.sources) || b.sources.some((s) => !(ASSISTANT_SOURCES as readonly string[]).includes(s)) || new Set(b.sources).size !== b.sources.length) {
    return 'sources must be a list of known sources without repeats';
  }
  if (!isInt(b.monthlyQuestionLimit, 0, ASSISTANT_LIMITS.monthlyQuestionLimitMax)) return `monthlyQuestionLimit must be a whole number from 0 to ${ASSISTANT_LIMITS.monthlyQuestionLimitMax}`;
  if (!isInt(b.retentionDays, ASSISTANT_LIMITS.retentionDaysMin, ASSISTANT_LIMITS.retentionDaysMax)) return `retentionDays must be a whole number from ${ASSISTANT_LIMITS.retentionDaysMin} to ${ASSISTANT_LIMITS.retentionDaysMax}`;
  return null;
}

function topicRefusal(topic: unknown): string | null {
  if (topic === undefined || topic === null) return null;
  const t = topic as Partial<{ kind: string; vmId: unknown; page: unknown }>;
  if (t.kind === 'vm') return typeof t.vmId === 'string' && t.vmId ? null : 'topic.vmId required';
  if (t.kind === 'page') return (ASSISTANT_PAGE_TOPICS as readonly unknown[]).includes(t.page) ? null : 'unknown page topic';
  return 'unknown topic kind';
}

/** The deterministic stub answer: which records it "read" for this question and topic, what it says, and the buttons. */
function answer(text: string, topic: AssistantTopicV1 | null, role: Role): Pick<StoredMessage, 'text' | 'sources' | 'actions' | 'failed'> {
  if (getScenario() === 'error') {
    return { text: 'The AI provider did not answer in time, so there is no answer to this question. Nothing was made up. Please ask again in a moment.', sources: [], failed: true };
  }
  const q = text.toLowerCase();
  const sources: AssistantSourceReadV1[] = [];
  const actions: AssistantActionV1[] = [];
  const lines: string[] = [];
  const vm = topic?.kind === 'vm' ? db.vms.find((v) => v.id === topic.vmId) : undefined;
  if (vm) {
    for (const s of ['vm-status', 'stop-causes'] as const) sources.push(read(s, vm.name, role));
    if (/log|error|boot|fail/.test(q)) sources.push(read('vm-activity-log', vm.name, role, 'read live with your organisation’s Azure account'));
    const v = vm as typeof vm & { lastStartError?: string | null };
    if (v.quarantined) lines.push(`${vm.name} has left management, so the app no longer watches or controls it; Azure keeps billing it as usual.`);
    else if (v.lastStartError === 'spot_price_too_low') lines.push(`${vm.name} is asleep because the spot price is above its maximum price; Azure will not start it until the price drops or the maximum is raised.`);
    else if (vm.capacityBlocked) lines.push(`${vm.name} is down because Azure has no spot capacity for ${vm.size} in ${vm.region} right now. The worker keeps retrying.`);
    else if (vm.quotaBlocked) lines.push(`${vm.name} is down because the spot vCPU quota in ${vm.region} is used up.`);
    else if (vm.powerState === 'running') lines.push(`${vm.name} is running (${vm.size}, ${vm.region}).`);
    else lines.push(`${vm.name} is asleep (${vm.powerState}). Its disk and public IP keep billing while it sleeps.`);
    if (vm.evictedAt) { sources.push(read('eviction-history', vm.name, role)); lines.push('It was evicted recently: Azure took the spot capacity back.'); }
    if (canPower(role) && !v.quarantined) {
      if (vm.powerState !== 'running' && v.lastStartError !== 'spot_price_too_low') actions.push({ kind: 'wake', vmId: vm.id, label: `Wake ${vm.name}` });
      if (vm.powerState === 'running') actions.push({ kind: 'keep-awake', vmId: vm.id, label: 'Keep awake for 60 minutes' });
      // A schedule is offered only where the product supports it (BUILD-PLAN Codex NEW-1): a managed spot box.
      if (vm.priority === 'spot' && /schedule|sleep|night|weekend/.test(q)) actions.push({ kind: 'add-schedule', vmId: vm.id, label: 'Add a schedule' });
      if (role === 'admin' && vm.priority === 'spot' && (v.lastStartError || vm.capacityBlocked || /size|resize|bigger|smaller/.test(q))) {
        actions.push({ kind: 'resize', vmId: vm.id, label: 'Try another size…' });
      }
    }
  } else {
    sources.push(read('notifications', null, role));
    if (topic?.kind === 'page' && topic.page === 'create') {
      lines.push('Tell me what you will run on it and I can suggest a size. Small dev boxes usually start at 2–4 CPUs.');
      if (role === 'admin') actions.push({ kind: 'open-create', label: 'Open the wizard' });
    } else {
      lines.push('In the last 24 hours: one eviction (spot-recovering), one machine blocked by its maximum price (spot-blocked) and a budget nearing its limit.');
    }
  }
  if (/cost|spend|expensive|price|bill|month/.test(q) || (topic?.kind === 'page' && topic.page === 'cost')) {
    const c = read('cost-history', null, role);
    sources.push(c);
    lines.push(c.status === 'read'
      ? 'Billed cost this month is mostly ondemand-build-agent, which runs on-demand and never sleeps. Network traffic is not in the billed estimate yet (it lags about 2 days).'
      : 'I could not look at cost history: your role does not see it.');
    if (c.status === 'read') actions.push({ kind: 'open-page', page: 'cost', label: 'Open Cost' });
  }
  if (/audit|who |changed|history|role/.test(q) || (topic?.kind === 'page' && topic.page === 'settings')) {
    const a = read('org-audit', null, role);
    sources.push(a);
    lines.push(a.status === 'read' ? 'The organisation audit shows no setting changes in the last 7 days.' : 'I could not look at the organisation audit: your role does not see it.');
  }
  if (/delete|operation/.test(q)) sources.push(read('box-operations', null, role));
  // At most 4 tool calls per question (BUILD-PLAN B2): the records considered beyond that are not read.
  return { text: lines.join(' '), sources: sources.slice(0, 4), actions: actions.slice(0, 2) };
}

export function handleAssistant(method: string, rawPath: string, body: unknown): MockResult | null {
  const path = rawPath.split('?')[0];
  if (!path.startsWith('/mt/assistant/')) return null;
  const role = getRole();
  if (path === '/mt/assistant/status' && method === 'GET') return ok(status());
  if (path === '/mt/assistant/settings') {
    syncScenario();
    if (role !== 'admin') return err(403, 'org-admin required');
    if (method === 'GET') return ok(settings);
    if (method === 'PUT') {
      const refused = settingsRefusal(body);
      if (refused) return err(400, refused);
      const b = body as AssistantSettingsV1;
      settings = { enabled: b.enabled, sources: [...b.sources], monthlyQuestionLimit: b.monthlyQuestionLimit, retentionDays: b.retentionDays };
      return ok(settings);
    }
    return err(405, 'method not supported');
  }
  if (path === '/mt/assistant/threads' && method === 'GET') {
    return ok([...store()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((t) => summary(t, role)));
  }
  const one = /^\/mt\/assistant\/threads\/([^/]+)$/.exec(path);
  if (one) {
    const list = store();
    const t = list.find((x) => x.id === decodeURIComponent(one[1]));
    if (!t) return err(404, 'chat not found');
    if (method === 'GET') return ok(full(t, role));
    if (method === 'PATCH') {
      const title = (body as { title?: unknown } | null)?.title;
      if (typeof title !== 'string' || !title.trim() || title.trim().length > ASSISTANT_TITLE_MAX_CHARS) return err(400, `title must be 1–${ASSISTANT_TITLE_MAX_CHARS} characters`);
      t.title = title.trim();
      return ok(summary(t, role));
    }
    if (method === 'DELETE') {
      list.splice(list.indexOf(t), 1);
      return { status: 204, body: null };
    }
    return err(405, 'method not supported');
  }
  if (path === '/mt/assistant/ask' && method === 'POST') {
    const b = (body ?? {}) as { threadId?: unknown; topic?: unknown; text?: unknown };
    if (typeof b.text !== 'string' || !b.text.trim()) return err(400, 'text required');
    if (b.text.length > ASSISTANT_QUESTION_MAX_CHARS) return err(400, `a question is at most ${ASSISTANT_QUESTION_MAX_CHARS} characters`);
    const badTopic = topicRefusal(b.topic);
    if (badTopic) return err(400, badTopic);
    if (b.threadId !== undefined && typeof b.threadId !== 'string') return err(400, 'threadId must be a string');
    syncScenario();
    if (!settings.enabled) return err(403, 'The assistant is turned off for this organisation.');
    if (used >= settings.monthlyQuestionLimit) {
      return err(429, `This month's question limit is reached (${used} of ${settings.monthlyQuestionLimit}). An organisation admin can raise it in Settings → Assistant.`);
    }
    const list = store();
    let thread: StoredThread | undefined;
    if (b.threadId) {
      thread = list.find((x) => x.id === b.threadId);
      if (!thread) return err(404, 'chat not found');
      if (b.topic) return err(400, 'the topic of a chat is fixed once its first question is sent');
    }
    const topic = (thread ? thread.topic : (b.topic as AssistantTopicV1 | null | undefined) ?? null);
    if (!thread && topic?.kind === 'vm' && !db.vms.some((v) => v.id === topic.vmId)) return err(404, 'machine not found');
    const text = b.text.trim();
    const now = new Date().toISOString();
    if (!thread) {
      thread = { id: `th-${role}-n${++seq}`, title: text.slice(0, ASSISTANT_TITLE_MAX_CHARS), topic, updatedAt: now, messages: [] };
      list.unshift(thread);
    }
    const question: StoredMessage = { id: `m${++seq}`, author: 'user', text, at: now };
    const stub = answer(text, topic, role);
    const reply: StoredMessage = { id: `m${++seq}`, author: 'assistant', at: now, ...stub, roles: answerRoles(stub.sources ?? []) };
    thread.messages.push(question, reply);
    thread.updatedAt = now;
    used += 1;
    return ok({ thread: summary(thread, role), question: strip(question), answer: strip(reply), usage: status().usage });
  }
  return err(404, 'not found');
}
