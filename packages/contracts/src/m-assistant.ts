/**
 * UI-P1-003 wave 8 — the read-only Assistant (design/ui-redesign-2026-12/BUILD-PLAN.md "Wave 8 — assistant design").
 *
 * Shared by the API (`/mt/assistant/*`), the web client and the mock layer. Every shape here is what a CALLER may see:
 * stored tool results, provider prompts and the roles each record requires never leave the server.
 */

/** The fixed catalogue of read-only sources the server may read for a question (the model only NAMES one). */
export const ASSISTANT_SOURCES = [
  'vm-list',
  'vm-status',
  'vm-audit',
  'stop-causes',
  'eviction-history',
  'notifications',
  'box-operations',
  'org-audit',
  'cost-history',
  'vm-activity-log',
  'vm-serial-log',
] as const;
export type AssistantSourceV1 = (typeof ASSISTANT_SOURCES)[number];

/** Plain-language names for the sources, shown under each answer ("Records read"). */
export const ASSISTANT_SOURCE_LABEL: Record<AssistantSourceV1, string> = {
  'vm-list': 'Machine list',
  'vm-status': 'Machine state',
  'vm-audit': 'Machine history',
  'stop-causes': 'Why it stopped',
  'eviction-history': 'Eviction history',
  notifications: 'Notifications',
  'box-operations': 'Operations in progress and finished',
  'org-audit': 'Organisation audit',
  'cost-history': 'Cost history',
  'vm-activity-log': 'Azure activity log (live)',
  'vm-serial-log': 'Boot log errors (live)',
};

/** Sources that need ONE machine as their target; the rest are organisation-level. */
export const ASSISTANT_VM_SOURCES: readonly AssistantSourceV1[] = ['vm-status', 'vm-audit', 'stop-causes', 'vm-activity-log', 'vm-serial-log'];
/** Sources that make a live Azure read with the organisation's own account credential (named in the answer). */
export const ASSISTANT_LIVE_SOURCES: readonly AssistantSourceV1[] = ['vm-activity-log', 'vm-serial-log'];

/** Pages a chat may be about when it was opened outside a machine page. */
export const ASSISTANT_PAGE_TOPICS = ['overview', 'machines', 'existing-machines', 'cost', 'accounts', 'events', 'settings', 'create'] as const;
export type AssistantPageTopicV1 = (typeof ASSISTANT_PAGE_TOPICS)[number];

/** What a chat is about. Fixed once the first question is sent; another topic is a new chat. */
export type AssistantTopicV1 = { kind: 'vm'; vmId: string } | { kind: 'page'; page: AssistantPageTopicV1 };

/** The fixed catalogue of product actions an answer may PROPOSE. Each opens the normal confirm dialog; none runs itself. */
export const ASSISTANT_ACTIONS = ['wake', 'keep-awake', 'add-schedule', 'resize', 'open-create', 'open-page'] as const;
export type AssistantActionKindV1 = (typeof ASSISTANT_ACTIONS)[number];

export interface AssistantActionV1 {
  kind: AssistantActionKindV1;
  /** The machine it acts on (wake, keep-awake, add-schedule, resize). */
  vmId?: string;
  /** The page it opens (open-page). */
  page?: AssistantPageTopicV1;
  /** Button text, written by the server, never by the model. */
  label: string;
}

/** One record the server considered for an answer, and whether it was read. */
export interface AssistantSourceReadV1 {
  source: AssistantSourceV1;
  /** Machine name for a machine source; null for an organisation-level one. */
  target: string | null;
  status: 'read' | 'not-read-role' | 'not-read-off' | 'not-found' | 'failed' | 'withheld';
  /** Plain words, e.g. "your role does not see this", "2 lines withheld: could not be cleaned with confidence". */
  note?: string;
}

export interface AssistantMessageV1 {
  id: string;
  author: 'user' | 'assistant';
  text: string;
  at: string;
  /** Assistant answers: the records considered (read or not, and why). */
  sources?: AssistantSourceReadV1[];
  /** Assistant answers: proposed actions, already checked against the machine and the asker's role. */
  actions?: AssistantActionV1[];
  /** Assistant answers that failed (provider down, deadline): the text says what happened; nothing was invented. */
  failed?: true;
}

export interface AssistantThreadSummaryV1 {
  id: string;
  /** The person's own first question (trimmed). */
  title: string;
  topic: AssistantTopicV1 | null;
  /** Machine name for a vm topic (role-filtered like answers); null when unknown or hidden. */
  topicLabel: string | null;
  updatedAt: string;
  /** Last visible answer's first line, or null when hidden by the current role. */
  preview: string | null;
}

export interface AssistantThreadV1 extends AssistantThreadSummaryV1 {
  messages: AssistantMessageV1[];
  /** Answers hidden because the asker's current role does not cover the records they used. */
  hiddenCount: number;
}

export const ASSISTANT_QUESTION_MAX_CHARS = 2000;
export const ASSISTANT_TITLE_MAX_CHARS = 120;

export interface AssistantAskRequestV1 {
  /** Absent on the first question of a new chat. */
  threadId?: string;
  /** Only on the first question; ignored (refused) once the chat has a topic. */
  topic?: AssistantTopicV1 | null;
  text: string;
}

export interface AssistantUsageV1 {
  /** UTC month, YYYY-MM. */
  month: string;
  used: number;
  limit: number;
}

export interface AssistantAskResponseV1 {
  thread: AssistantThreadSummaryV1;
  question: AssistantMessageV1;
  answer: AssistantMessageV1;
  usage: AssistantUsageV1;
}

export interface AssistantSettingsV1 {
  /** Default OFF: the organisation admin turns it on after reading what is sent to the AI provider. */
  enabled: boolean;
  /** Which sources it may read (a subset of ASSISTANT_SOURCES). */
  sources: AssistantSourceV1[];
  /** Questions per calendar month (UTC) for the whole organisation; 0 = no new questions. */
  monthlyQuestionLimit: number;
  /** Chats are deleted this many days after their last message. */
  retentionDays: number;
}

export const ASSISTANT_SETTINGS_DEFAULTS: AssistantSettingsV1 = {
  enabled: false,
  sources: [...ASSISTANT_SOURCES],
  monthlyQuestionLimit: 200,
  retentionDays: 90,
};
export const ASSISTANT_LIMITS = { monthlyQuestionLimitMax: 10_000, retentionDaysMin: 1, retentionDaysMax: 90 } as const;

/** GET /mt/assistant/status — what the entry points need: is it on, may this person use it, and the month's usage. */
export interface AssistantStatusV1 {
  enabled: boolean;
  usage: AssistantUsageV1;
  /** Plain statement of what leaves the platform when a question is asked (shown before turning it on). */
  egressStatement: string;
}
