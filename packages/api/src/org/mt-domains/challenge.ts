/**
 * Ownership-verification challenge generation + the verify DECISION (design §5) — the anti-bypass / anti-forge core.
 *
 * The TXT proof is **nonce-bound, tenant-bound, time-limited**; the persisted material stores ONLY an HMAC of the
 * expected value (the raw nonce is shown once at issue and never persisted — codex-7). Verify HMACs the live-resolved
 * TXT under the same key and **constant-time-compares**. PURE domain logic (§3.6): the resolver result is INJECTED —
 * there is no DNS/HTTP here, so the whole decision is unit-testable with no infra.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { NameGeneration } from '../../azure/ownership-names';
import { canonicalizeDomain } from './host-canonical';

/**
 * The names a customer publishes in their DNS, per name generation. A domain keeps the generation it was registered with
 * for every later re-proof, because the customer has already created those records.
 */
export const DNS_NAMES = {
  1: { verify: '_spot-verify', reverify: '_spot-reverify', value: 'spot-verify=' },
  2: { verify: '_idlezero-verify', reverify: '_idlezero-reverify', value: 'idlezero-verify=' },
} as const satisfies Record<NameGeneration, { verify: string; reverify: string; value: string }>;

/** The generation a newly registered domain gets. Records without a stored generation are generation 1. */
export { NEW_DOMAIN_GENERATION } from '../../../../contracts/src/connection-names';

/** The install-time ownership record name. */
export function verifyRecordName(domain: string, names: NameGeneration = 1): string {
  return `${DNS_NAMES[names].verify}.${canonicalizeDomain(domain)}`;
}

/** The ROTATING re-verify record name — DISTINCT from the install-time TXT, so a stale install TXT can never satisfy
 *  a re-verify cycle (design §4.3). */
export function reverifyRecordName(domain: string, names: NameGeneration = 1): string {
  return `${DNS_NAMES[names].reverify}.${canonicalizeDomain(domain)}`;
}

/** Keyed HMAC (hex) — the only proof material persisted. Constant-time-comparable; never reversible to the nonce. */
export function hmacOf(value: string, hmacKey: string): string {
  return createHmac('sha256', hmacKey).update(value, 'utf8').digest('hex');
}

/** Constant-time equality of two hex HMAC strings (length-checked to keep timingSafeEqual from throwing). */
function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export interface IssueChallengeInput {
  orgId: string;
  domain: string;
  nowMs: number;
  ttlMs: number;
  hmacKey: string;
  /** Bumped each re-verify cycle so a value from a prior cycle can't satisfy the new one (design §4.3). 0 = install. */
  reverifyEpoch?: number;
  /** The domain's stored name generation; missing = 1. */
  names?: NameGeneration;
  /** Test-only: pin the random nonce so tenant/epoch binding is observable deterministically. */
  fixedNonce?: string;
}

export interface IssuedChallenge {
  recordName: string;
  /** The RAW TXT value — returned to the operator EXACTLY ONCE at issue, never persisted (codex-7). */
  recordValue: string;
  /** The ONLY persisted proof material (an HMAC of recordValue under the server key). */
  recordValueHmac: string;
  expiresAtMs: number;
}

/**
 * Mint a fresh challenge. The TXT value embeds an unguessable nonce **bound to (orgId, domain, reverifyEpoch)** — so
 * one tenant's published TXT can never verify another tenant's claim (design §5, A1), and a prior-epoch value can
 * never satisfy a later re-verify cycle.
 */
export function issueChallenge(input: IssueChallengeInput): IssuedChallenge {
  const domain = canonicalizeDomain(input.domain);
  const epoch = input.reverifyEpoch ?? 0;
  const names = input.names ?? 1;
  const nonce = input.fixedNonce ?? randomBytes(24).toString('base64url');
  // bind the nonce to (orgId, domain, epoch) — a verbatim copy under a different tenant/epoch yields a different value
  const bound = `${input.orgId}:${domain}:${epoch}:${nonce}`;
  const recordValue = `${DNS_NAMES[names].value}${hmacOf(bound, input.hmacKey).slice(0, 43)}`; // a derived, unguessable token
  return {
    recordName: epoch > 0 ? reverifyRecordName(domain, names) : verifyRecordName(domain, names),
    recordValue,
    recordValueHmac: hmacOf(recordValue, input.hmacKey),
    expiresAtMs: input.nowMs + input.ttlMs,
  };
}

/** The minimal persisted material the verify decision needs (mirrors `o_<orgId>_domain_challenges` — no plaintext). */
export interface ChallengeMaterial {
  recordValueHmac: string;
  expiresAtMs: number;
}

export type VerifyOutcome = 'satisfied' | 'pending' | 'expired';

export interface DecideVerifyInput {
  material: ChallengeMaterial;
  /** The TXT values the (authoritative) resolver returned for the record name — injected (no I/O here, §3.6). */
  resolvedTxtValues: string[];
  nowMs: number;
  hmacKey: string;
}

export interface VerifyDecision {
  outcome: VerifyOutcome;
}

/**
 * The verify DECISION (design §4.2 / §5). Whitelist over blacklist, fail-closed:
 *  - past the TTL → `expired` (never accept; the caller re-issues — A1 anti-replay-of-expired);
 *  - any resolved TXT whose HMAC constant-time-matches the stored hmac → `satisfied`;
 *  - otherwise (absent, wrong, or guessed value) → `pending` (retry within the TTL — propagation lag is not a failure).
 * A wrong/guessed value is NEVER `satisfied` (it stays pending), so another tenant's TXT can't verify this claim.
 */
export function decideVerify(input: DecideVerifyInput): VerifyDecision {
  if (input.nowMs > input.material.expiresAtMs) return { outcome: 'expired' };
  for (const value of input.resolvedTxtValues) {
    if (typeof value !== 'string') continue;
    if (constantTimeEqualHex(hmacOf(value, input.hmacKey), input.material.recordValueHmac)) {
      return { outcome: 'satisfied' };
    }
  }
  return { outcome: 'pending' };
}
