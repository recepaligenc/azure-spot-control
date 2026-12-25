import type { CreateBoxRequestV1 } from '@idlezero/contracts';
import { ApiError } from '../api';

/**
 * The CREATE ATTEMPT JOURNAL (REQ-BOX-TEMPLATE, design §3.3 (b)): the exact request, written BEFORE it is sent, with the
 * `requestId` that lets the server find the first attempt again. A lost answer, a reload or a crash never loses it, so a
 * retry never starts a second machine on its own. localStorage on purpose (unlike the editable draft): the journal stands
 * for a machine that may already exist and bill, so closing the tab must not forget it.
 *
 * ONLY a no-attempt rejection or a `failed-safely` answer ends it; every other outcome keeps it (design §3.3 (b)).
 */
export interface CreateJournalScope { orgId: string; userId: string }

export interface CreateJournalV1 {
  v: 1;
  requestId: string;
  scope: CreateJournalScope;
  /** The box name, for the "being confirmed" line. */
  name: string;
  /** The template the form was prefilled from, if any. */
  templateId: string | null;
  /** The exact normalized request that was (or is about to be) sent — a retry sends THIS, never a re-read of the form. */
  payload: CreateBoxRequestV1;
  startedAt: string;
}

const KEY = 'idlezero.create.journal.v1';

/** Mint the id of a new logical attempt. */
export function newRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // very old runtimes only: a v4-shaped id from Math.random is enough here — the server only needs it unique per org
  return 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/[x]/g, () => Math.floor(Math.random() * 16).toString(16));
}

/** Can the journal be kept at all? When not, the form warns before any attempt (resume would be impossible). */
export function journalStorageAvailable(): boolean {
  try {
    const probe = `${KEY}.probe`;
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return true;
  } catch {
    return false;
  }
}

export function saveJournal(j: CreateJournalV1): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(j));
    return true;
  } catch {
    return false; // the caller has warned (journalStorageAvailable); a failed write must not pretend the attempt is kept
  }
}

/** The open journal of THIS org and user, or null (absent, corrupt, wrong version, or another person's — never thrown). */
export function loadJournal(scope: CreateJournalScope): CreateJournalV1 | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const j = JSON.parse(raw) as CreateJournalV1;
    const str = (x: unknown): x is string => typeof x === 'string' && x !== '';
    if (
      j?.v !== 1 || !str(j.requestId) || !str(j.name) || !str(j.startedAt)
      || !j.scope || j.scope.orgId !== scope.orgId || j.scope.userId !== scope.userId
      || !(j.templateId === null || str(j.templateId))
      || !j.payload || typeof j.payload !== 'object' || !str(j.payload.name)
    ) return null;
    return j;
  } catch {
    return null;
  }
}

export function clearJournal(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* nothing to clear */
  }
}

/**
 * What a failed create submit means for the journal. `none`: the server said no attempt exists (`attempt: 'none'` on a
 * rejection before any reservation) — the journal ends and the form is editable. `keep`: ANYTHING else — attempt-state
 * 409s, a 408, a post-reservation 401/403, a network error, a 5xx, a body without the marker — the attempt may exist.
 */
export function journalVerdict(e: unknown): 'none' | 'keep' {
  return e instanceof ApiError && e.body?.attempt === 'none' ? 'none' : 'keep';
}
