import { ASSISTANT_SOURCE_LABEL, type AssistantPageTopicV1, type AssistantSourceReadV1, type AssistantTopicV1 } from '@idlezero/contracts';
import type { SaasView, Workspace } from '../SaasSidebar';

/**
 * PURE helpers of the Assistant (UI-P1-003 wave 8): what a chat is about, in words, and which screen gives which topic.
 * No React here, so the mapping is testable without mounting the shell.
 */

/** The page names a chat about a page shows ("Topic: Cost"). */
export const PAGE_TOPIC_LABEL: Record<AssistantPageTopicV1, string> = {
  overview: 'Overview', machines: 'Machines', 'existing-machines': 'Existing machines', cost: 'Cost', accounts: 'Cloud accounts',
  events: 'Events', settings: 'Settings', create: 'New machine',
};

/** The screen an `open-page` action (or a page topic) opens. `events` is the notification list every member can read. */
export const PAGE_TOPIC_VIEW: Record<AssistantPageTopicV1, SaasView> = {
  overview: 'overview', machines: 'boxes', 'existing-machines': 'governance', cost: 'cost', accounts: 'accounts',
  events: 'notifications', settings: 'settings', create: 'create',
};

/** Which page topic a screen gives a NEW chat opened from it (the approved Mock 2 `TOPIC`). null = no topic. */
const VIEW_TOPIC: Partial<Record<SaasView, AssistantPageTopicV1>> = {
  overview: 'overview',
  boxes: 'machines', eviction: 'machines', domains: 'machines',
  governance: 'existing-machines',
  create: 'create', templates: 'create',
  cost: 'cost', budgets: 'cost', financials: 'cost',
  accounts: 'accounts', connector: 'accounts', permissions: 'accounts', events: 'accounts',
  notifications: 'events',
  settings: 'settings', members: 'settings', roles: 'settings', billing: 'settings', activity: 'settings', platform: 'settings',
};

export interface ScreenTopic {
  topic: AssistantTopicV1 | null;
  /** The machine name when the topic is a machine and the screen knows it; null otherwise. */
  label: string | null;
}

/**
 * The topic a new chat opened from this screen starts with: the machine on an Azure machine detail, the page otherwise,
 * nothing on the Assistant page itself. An AWS machine detail is not an Azure machine the assistant's tools can read, so it
 * gets the Machines page topic.
 */
export function screenTopic(view: SaasView, entityId: string | null, workspace: Workspace, machineName: (id: string) => string | null): ScreenTopic {
  if (view === 'boxes' && entityId && workspace !== 'aws') return { topic: { kind: 'vm', vmId: entityId }, label: machineName(entityId) };
  const page = VIEW_TOPIC[view];
  return { topic: page ? { kind: 'page', page } : null, label: null };
}

/** "spot-blocked", "Cost", "a machine" (a machine topic whose name the current role may not see), or "General". */
export function topicText(topic: AssistantTopicV1 | null, label: string | null): string {
  if (!topic) return 'General';
  if (topic.kind === 'page') return PAGE_TOPIC_LABEL[topic.page];
  return label ?? 'a machine';
}

/** Ready questions for a new chat (real buttons in the drawer), per topic. */
export function starters(topic: AssistantTopicV1 | null): string[] {
  if (!topic) return ['What should I look at today?', 'Why did the cost go up this month?'];
  if (topic.kind === 'vm') return ['Why is it in this state?', 'How much did it cost this month?', 'What do I lose if I delete it?'];
  switch (topic.page) {
    case 'overview': return ['What should I look at today?', 'What changed this week?'];
    case 'machines': return ['Which machines are idle?', 'Which one costs the most?'];
    case 'existing-machines': return ['Which of these can you manage?'];
    case 'create': return ['Which size should I pick?', 'Spot or on-demand?'];
    case 'cost': return ['Why did the cost go up this month?', 'The 3 most expensive machines'];
    case 'accounts': return ['Which permission is missing?', 'What can this account not see?'];
    case 'events': return ['What happened recently?', 'Why was a machine evicted?'];
    case 'settings': return ['Explain the roles'];
  }
}

const NOT_READ: Record<Exclude<AssistantSourceReadV1['status'], 'read'>, string> = {
  'not-read-role': 'your role does not see this',
  'not-read-off': 'turned off in Assistant settings',
  'not-found': 'not found',
  failed: 'could not be read',
  withheld: 'withheld: could not be cleaned with confidence',
};

/** One "Records read" line: "Machine history · spot-blocked" or "Organisation audit — not read: your role does not see this". */
export function sourceLine(s: AssistantSourceReadV1): string {
  const name = `${ASSISTANT_SOURCE_LABEL[s.source]}${s.target ? ` · ${s.target}` : ''}`;
  if (s.status === 'read') return s.note ? `${name} — ${s.note}` : name;
  return `${name} — not read: ${s.note ?? NOT_READ[s.status]}`;
}

export const sameTopic = (a: AssistantTopicV1 | null, b: AssistantTopicV1 | null): boolean =>
  a === b || (!!a && !!b && (a.kind === 'vm' ? b.kind === 'vm' && a.vmId === b.vmId : b.kind === 'page' && a.page === b.page));
