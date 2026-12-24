/**
 * Plain words for the audit action codes the server writes (follow-up timeline-plain-labels, 2026-09-22).
 *
 * The box Timeline and the org activity feed printed the raw codes — `power-failed`, `override-clear`,
 * `access-mode-set:private` — which answer "what happened?" in the server's vocabulary rather than the reader's.
 *
 * TWO RULES keep this honest as the server grows new codes:
 *  - A code this map does not know is NOT guessed at: it is shown as its own words with the hyphens removed
 *    ("event superseded"), never mapped to the nearest-sounding label. The raw code stays available as the
 *    element's `title`, so nothing is hidden from someone diagnosing a problem.
 *  - A qualifier after `:` (the server writes `access-mode-set:private`, `drift-detected:ok`) is kept and shown in
 *    parentheses — it carries the one fact the reader needs.
 */
const LABEL: Record<string, string> = {
  'stop-cause-corrected': 'Stop classification corrected',
  start: 'Started',
  stop: 'Stopped',
  deallocate: 'Stopped (deallocated)',
  override: 'Manual override set',
  'override-clear': 'Manual override cleared',
  'schedule-change': 'Schedule changed',
  evicted: 'Evicted by Azure (spot capacity reclaimed)',
  recovered: 'Back after an eviction',
  'capacity-blocked': 'Start blocked — no spot capacity',
  'quota-blocked': 'Start blocked — quota reached',
  'power-failed': 'Start or stop failed',
  quarantined: 'Left management (managed tag removed or box deleted outside)',
  unquarantined: 'Back under management',
  'external-resize': 'Resized outside this product',
  'idle-kept-awake': 'Kept awake (idle sleep deferred)',
  'idle-policy-changed': 'Idle policy changed',
  'access-mode-set': 'Access mode set',
  'lockdown-applied': 'Network lockdown applied',
  'drift-detected': 'Network drift detected',
  'private-infra-provisioned': 'Private access set up',
  create: 'Created',
  clone: 'Cloned',
  delete: 'Deletion requested',
  release: 'Released from management',
  adopt: 'Adopted into management',
  'set-project': 'Project changed',
  'quota-increase': 'Quota increase requested',
  'run-command': 'Command run on the box',
  'azure-interactive-enroll': 'Enrolled for Connect Microsoft',
  'azure-interactive-power-requested': 'Power change requested (Connect Microsoft)',
  'azure-interactive-power-accepted': 'Power change accepted by Azure (Connect Microsoft)',
  'assistant-question': 'Question asked to the assistant',
  'assistant-read': 'Record read by the assistant',
  'assistant-settings-changed': 'Assistant settings changed',
  'assistant-chat-deleted': 'Assistant chat deleted',
};

/** The reader's words for an audit code; an unknown code in its own words, never a guess. */
export function auditLabel(code: string): string {
  const raw = typeof code === 'string' ? code.trim() : '';
  if (!raw) return 'Unrecorded action';
  const at = raw.indexOf(':');
  const base = at === -1 ? raw : raw.slice(0, at);
  const qualifier = at === -1 ? '' : raw.slice(at + 1).trim();
  const words = LABEL[base] ?? humanize(base);
  return qualifier ? `${words} (${humanize(qualifier).toLowerCase()})` : words;
}

function humanize(code: string): string {
  const spaced = code.replace(/[-_]+/g, ' ').trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : code;
}
