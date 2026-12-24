/**
 * PURE (§3.6) — the resumable handoff link that makes the two-administrator wait workable.
 *
 * WHY THIS EXISTS. Consent and the RBAC grant are usually performed by different people (design §2.1). When the
 * signer who consented cannot assign roles, the attempt sits in `awaiting-subscription-admin` — and without a way
 * for a colleague to pick it up, that state is just a nicer-looking dead end. §5.5 is explicit: never a dead end,
 * never a silent retry under another identity.
 *
 * WHY THE TOKEN IS A HASH, NOT A SECRET WE STORE. The link goes by email or chat to someone who is not yet a user
 * of our product, so it is a bearer credential in the wild. We keep only its SHA-256 and compare hashes — a leak
 * of our own store then yields nothing usable, exactly like a password digest. The raw token is returned ONCE at
 * issue and never again, which is also why `issueHandoff` returns it separately from the record.
 *
 * WHAT IT DELIBERATELY DOES NOT DO: grant anything. Consuming a handoff only proves the bearer opened the right
 * link; the ARM write that follows still runs under THEIR delegated token and their own `roleAssignments/write`.
 * A handoff that conferred authority would be a privilege-escalation primitive sent over email.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { CONNECT_LIMITS } from './connect-time-limits';

/** Long enough that guessing is not a strategy; the link is a bearer credential in the wild. */
const TOKEN_BYTES = 32;
/** Short enough that a forwarded link stops working, long enough for a colleague in another timezone. */
export const HANDOFF_TTL_MS = CONNECT_LIMITS.handoffLinkMs;

export interface HandoffRecord {
  handoffId: string;
  /** SHA-256 of the raw token. The raw value is never stored. */
  tokenHash: string;
  orgId: string;
  accountId: string;
  attemptId: string;
  expiresAt: string;
  /** Set once consumed — a handoff is single-use, so a forwarded link cannot be replayed. */
  consumedAt: string | null;
}

export type HandoffRejection =
  | 'not-found'
  | 'expired'
  | 'already-consumed'
  /** The token did not match this record — a wrong or tampered link. */
  | 'token-mismatch'
  /** The link belongs to a different org or account than the caller is acting on. */
  | 'wrong-target';

export type HandoffCheck = { ok: true } | { ok: false; reason: HandoffRejection };

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Mint a handoff. Returns the record to store AND the raw token to put in the link — separately, because the raw
 * value must never reach the store.
 */
export function issueHandoff(
  input: { handoffId: string; orgId: string; accountId: string; attemptId: string },
  nowMs: number,
  ttlMs: number = HANDOFF_TTL_MS,
): { record: HandoffRecord; rawToken: string } {
  const rawToken = randomBytes(TOKEN_BYTES).toString('base64url');
  return {
    rawToken,
    record: {
      handoffId: input.handoffId,
      tokenHash: sha256(rawToken),
      orgId: input.orgId,
      accountId: input.accountId,
      attemptId: input.attemptId,
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      consumedAt: null,
    },
  };
}

/** Constant-time compare of two hex digests, so a mismatch cannot be found by timing. */
function hashesMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * May this token consume this handoff, for this target?
 *
 * ORDER MATTERS and is deliberate: the token is checked BEFORE expiry and consumption. Answering "expired" to a
 * WRONG token would confirm that a valid handoff exists at that id — an oracle for anyone probing links. A caller
 * holding a bad token learns only `token-mismatch`.
 */
export function checkHandoff(
  record: HandoffRecord | null,
  rawToken: string,
  target: { orgId: string; accountId: string },
  nowMs: number,
): HandoffCheck {
  if (!record) return { ok: false, reason: 'not-found' };
  if (!hashesMatch(record.tokenHash, sha256(rawToken))) return { ok: false, reason: 'token-mismatch' };
  // Only now, with the bearer proven, do we disclose anything about the record's state.
  if (record.orgId !== target.orgId || record.accountId !== target.accountId) return { ok: false, reason: 'wrong-target' };
  if (record.consumedAt) return { ok: false, reason: 'already-consumed' };
  if (Date.parse(record.expiresAt) <= nowMs) return { ok: false, reason: 'expired' };
  return { ok: true };
}

/** Mark it used. Single-use is what stops a forwarded link being replayed after the first admin finished. */
export function consumeHandoff(record: HandoffRecord, nowMs: number): HandoffRecord {
  return { ...record, consumedAt: new Date(nowMs).toISOString() };
}
