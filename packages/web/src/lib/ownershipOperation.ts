import type { OwnershipOperationRequestV1, OwnershipOperationViewV1, ReadoptRefusalReasonV1 } from '@idlezero/contracts';

/**
 * The words of the ownership protocol (design/MULTI-TENANT-DESIGN.md §13.6.1, §13.13 AC12, §14.5), in one place: the box
 * page's operation panel, the Re-adopt refusal and the Stop-managing dialog all read them from here, so one state is
 * worded one way (UI-CONSISTENCY §3). Plain words only: nothing here names an organization, a count, an account or a tag
 * value, and a refusal's operation id never reaches the screen.
 */

/** The api's own word for each request (`requestWords`, ownership-operations.service.ts) — the box page repeats it. */
export const REQUEST_WORDS: Record<OwnershipOperationRequestV1, string> = { adopt: 'adoption', release: 'release', readopt: 're-adopt' };

/** The action name a person retries to resume an unfinished request. */
const RETRY_WORDS: Record<OwnershipOperationRequestV1, string> = { adopt: 'the adoption', release: 'Stop managing', readopt: 'Re-adopt' };

/** The 409 codes of an ownership operation that met another, and the three refusals of a re-adopt. */
export type OwnershipRefusalCode =
  | 'ownership-op-in-progress' | 'ownership-op-other-kind' | 'ownership-write-unconfirmed' | 'ownership-account-unavailable'
  | 'ownership-ambiguous' | 'readopt-refused';

const REFUSAL_CODES: readonly OwnershipRefusalCode[] = [
  'ownership-op-in-progress', 'ownership-op-other-kind', 'ownership-write-unconfirmed', 'ownership-account-unavailable',
  'ownership-ambiguous', 'readopt-refused',
];
const REASONS: readonly ReadoptRefusalReasonV1[] = [
  'record-mismatch', 'name-prefix', 'no-instance-id', 'instance-unreadable', 'machine-replaced',
  'other-owner', 'out-of-scope', 'kind-mismatch', 'stray-spelling', 'shape-unsupported',
];

/** A 409 of the ownership protocol, validated at the boundary (§5.1) — what the screen may show of it. */
export interface OwnershipRefusal {
  code: OwnershipRefusalCode;
  /** The sentence the admin reads. */
  message: string;
  /** `readopt-refused` only. */
  reason?: ReadoptRefusalReasonV1;
  request?: OwnershipOperationRequestV1;
  /** `ownership-write-unconfirmed` only: ISO 8601, or null. */
  resolvableAt?: string | null;
}

const isRequest = (x: unknown): x is OwnershipOperationRequestV1 => x === 'adopt' || x === 'release' || x === 'readopt';

/**
 * The ownership refusal an error stands for, or null for any other failure. Duck-typed on `status` and `body` (what
 * `ApiError` carries) rather than `instanceof`, so a screen test that replaces the api module still exercises it. A body
 * that is not a 409, names a code this screen does not know, or has no sentence is NOT a refusal: it stays a generic error
 * and the caller shows its own message.
 */
export function ownershipRefusalOf(e: unknown): OwnershipRefusal | null {
  if (!e || typeof e !== 'object') return null;
  const { status, body } = e as { status?: unknown; body?: unknown };
  if (status !== 409 || !body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.message !== 'string' || !b.message.trim()) return null;
  if (typeof b.code !== 'string' || !(REFUSAL_CODES as readonly string[]).includes(b.code)) return null;
  const code = b.code as OwnershipRefusalCode;
  const reason = typeof b.reason === 'string' && (REASONS as readonly string[]).includes(b.reason) ? (b.reason as ReadoptRefusalReasonV1) : undefined;
  if (code === 'readopt-refused' && !reason) return null; // a refusal that does not say which condition failed is not the proof's
  return {
    code, message: b.message,
    ...(reason ? { reason } : {}),
    ...(isRequest(b.request) ? { request: b.request } : {}),
    ...(typeof b.resolvableAt === 'string' || b.resolvableAt === null ? { resolvableAt: b.resolvableAt as string | null } : {}),
  };
}

/** "14:32 UTC" for an ISO instant, or null when it is absent or unreadable. UTC on purpose: the reader and the server may differ. */
export function utcClock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  return `${new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)} UTC`;
}

/** "A change to this VM's tags is not yet confirmed — …": the one sentence for an unconfirmed write, on the panel and in a refusal. */
export function unconfirmedWords(resolvableAt: string | null | undefined, now: number = Date.now()): string {
  const clock = utcClock(resolvableAt);
  if (!clock) return "A change to this VM's tags is not yet confirmed — try again shortly.";
  const at = Date.parse(resolvableAt as string);
  return at > now
    ? `A change to this VM's tags is not yet confirmed — the app re-checks after ${clock}.`
    : "A change to this VM's tags is not yet confirmed — it can be re-checked now, so retry the action.";
}

/** The panel's title and body for an operation view — ONE way to word each state (UI-CONSISTENCY §3). */
export function operationWords(op: OwnershipOperationViewV1, now: number = Date.now()): { title: string; body: string; tone: 'blue' | 'orange' } {
  const what = REQUEST_WORDS[op.request];
  switch (op.state) {
    case 'running':
      return { title: 'Ownership change in progress', body: `A ${what} is in progress (phase ${op.phase}). Re-adopt and Stop managing are paused until it finishes.`, tone: 'blue' };
    case 'change-unconfirmed':
      return { title: 'Ownership change not confirmed', body: unconfirmedWords(op.resolvableAt, now), tone: 'orange' };
    case 'unfinished':
      return { title: 'Ownership change unfinished', body: `A ${what} did not finish (stopped at phase ${op.phase}). Retry ${RETRY_WORDS[op.request]} to resume it, or ask an org-admin to abandon it.`, tone: 'orange' };
  }
}

/**
 * The reason an OWNERSHIP action (`readopt` = Re-adopt, `release` = Stop managing) is paused on this box, or null when the api would
 * accept it. It mirrors the api's dispatch (§13.6.1) so the page explains before the click what the server would answer 409 to:
 *  · an attempt is running → 409 in-progress, for either action;
 *  · a tag write has no answer yet → 409 write-unconfirmed, until the time the app may settle it (D1) — after that the request settles it;
 *  · an unfinished operation of ANOTHER kind → 409 other-kind; one of the SAME kind is resumed by retrying it, so that stays enabled.
 * Power and project-tag requests are outside the protocol (design §13.11): the api does not gate them, so nothing here pauses them.
 */
export function ownershipActionBlock(op: OwnershipOperationViewV1 | undefined, action: 'readopt' | 'release', now: number = Date.now()): string | null {
  if (!op) return null;
  if (op.state === 'running') return `A ${REQUEST_WORDS[op.request]} is in progress on this VM — this is paused until it finishes`;
  if (op.state === 'change-unconfirmed') {
    const at = op.resolvableAt ? Date.parse(op.resolvableAt) : NaN;
    return Number.isFinite(at) && at <= now ? null : `${unconfirmedWords(op.resolvableAt, now).replace(/\.$/, '')} — this is paused until it is settled`;
  }
  return op.request === action ? null : `An unfinished ${REQUEST_WORDS[op.request]} must be finished first — retry it, or ask an org-admin to abandon it`;
}

/**
 * The sentence a refusal shows in place. The proof's own words (`readopt-refused`, `ownership-ambiguous`) are shown VERBATIM —
 * they were written for the admin. An unconfirmed write is worded like the panel; the other conflicts keep the server's
 * sentence minus the internal operation id, which is for support and not for the screen.
 */
export function refusalWords(r: OwnershipRefusal, now: number = Date.now()): string {
  if (r.code === 'readopt-refused' || r.code === 'ownership-ambiguous') return r.message;
  if (r.code === 'ownership-write-unconfirmed') return unconfirmedWords(r.resolvableAt, now);
  const plain = r.message.replace(/\s*\(operation [0-9A-Za-z]+\)/g, '').trim();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}
