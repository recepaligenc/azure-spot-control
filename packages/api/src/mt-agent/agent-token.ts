import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  AGENT_REPORT_TOKEN_MAX_TTL_SEC,
  POP_ASSERTION_MAX_TTL_SEC,
  type AgentReportTokenClaims,
  type PopAssertionClaims,
} from '../../../contracts/src/m9-1-devbox-agent';

/**
 * M9.1 agent credential verification (design §2.2 / §2.3) — the NON-session, per-BOX authority for the
 * session-less `/agent/idle-report` + `/agent/token` boundary. MIRRORS `mt-activator/activator-token.ts` exactly
 * (the proven non-session org-resolution path): a signed JWT-shaped credential carries the claims, the token's
 * `{orgId, accountId, vmResourceId, spotOrgNonce}` ARE the authority, and the REPORT BODY never sets the tenant
 * or the box. This module verifies CRYPTO + structural claims only; the org/account-active + claim-cross-check
 * checks layer ON TOP in the service (kid-valid alone is NOT enough — §2.2 checks 1–6).
 *
 * The mocked-build primitive is symmetric (HMAC) so it is unit-testable with no key infra — but the API is shaped
 * so the SERVER holds only a VERIFIER (never a bearer): `AgentVerifierKey.verifier` is the verification material
 * from `agent_keys.verifierMaterial` (the per-box PUBLIC key in production — codex F4; the matching private key
 * never leaves the guest). Swapping HMAC→asymmetric is a one-function change behind this seam.
 */

/**
 * The per-box verifier record the service resolves from the GLOBAL `agent_keys` registry (the only global read).
 * It carries the row's IDENTITY BINDING ({orgId, accountId, vmResourceId, spotOrgNonce}) — NOT just the verifier —
 * because in the mocked HMAC build the SAME per-box material signs both the PoP assertion AND the report token, so
 * a compromised agent could self-sign a report token with WIDENED claims. The report-token verifier therefore
 * rebinds every claim to THIS row (exact equality, incl. an EXACT revocationEpoch) and the service derives the
 * authority from the ROW, never the token payload (codex BLOCKER-1). In production the report token is signed by a
 * SERVER-only key (the agent can't sign one), making the rebind defense-in-depth — but the rebind holds regardless.
 */
export interface AgentVerifierKey {
  kid: string;
  verifier: string; // the verification material (mocked: HMAC secret; prod: the per-box public key)
  enabled: boolean; // false when `agent_keys.status === 'disabled'` → reject
  revocationEpoch: number; // the CURRENT epoch — a token whose epoch ≠ this is rejected (exact, not just `<`)
  // the row's authority binding — token claims MUST equal these exactly (the scope-widen defense)
  orgId: string;
  accountId: string;
  vmResourceId: string;
  spotOrgNonce: string;
}

export type AgentTokenRejectReason =
  | 'malformed'
  | 'kid_unknown'
  | 'kid_disabled'
  | 'bad_signature'
  | 'expired'
  | 'not_yet_valid'
  | 'ttl_too_long' // exp − iat exceeds the ceiling (a report token >15m / a PoP assertion >60s)
  | 'replayed'
  | 'scope_mismatch' // a token claim ≠ the agent_keys row binding (a self-signed widened-scope token)
  | 'revoked';

export type ReportTokenVerifyResult =
  | { ok: true; claims: AgentReportTokenClaims }
  | { ok: false; reason: AgentTokenRejectReason };
export type PopVerifyResult =
  | { ok: true; claims: PopAssertionClaims }
  | { ok: false; reason: AgentTokenRejectReason };

const SKEW_SEC = 60; // small clock-skew tolerance for iat-in-future (mirrors the activator replay window)

function b64urlDecode(s: string): string {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}
function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Sign a claims set into a compact JWS (HS256) over the verifier material — TEST/agent helper. */
function sign(claims: object & { kid: string }, verifier: string): string {
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: claims.kid })));
  const payload = b64url(Buffer.from(JSON.stringify(claims)));
  const sig = b64url(createHmac('sha256', verifier).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}
export function signAgentReportToken(claims: AgentReportTokenClaims, verifier: string): string {
  return sign(claims, verifier);
}
export function signPopAssertion(claims: PopAssertionClaims, verifier: string): string {
  return sign(claims, verifier);
}

/** Verify the signature + kid against the key record (the shared crypto check). Returns null on success. */
function checkSignature(h: string, p: string, sig: string, claimKid: string, key: AgentVerifierKey | null): AgentTokenRejectReason | null {
  if (!key) return 'kid_unknown';
  if (key.kid !== claimKid) return 'kid_unknown';
  if (!key.enabled) return 'kid_disabled';
  const expected = b64url(createHmac('sha256', key.verifier).update(`${h}.${p}`).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return 'bad_signature';
  return null;
}

/**
 * Verify a short-lived REPORT token (§2.2). PURE w.r.t. infra: the key lookup + the replay-seen predicate are
 * injected (the service backs them with the registry + a bounded jti cache). The 15-min ceiling is enforced HERE
 * so an over-long-lived token is never accepted even if a buggy/hostile mint emitted one.
 */
export function verifyAgentReportToken(
  token: string,
  key: AgentVerifierKey | null,
  nowSec: number,
  seenJti: (jti: string) => boolean,
): ReportTokenVerifyResult {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [h, p, sig] = parts;
  let claims: AgentReportTokenClaims;
  try {
    const c = JSON.parse(b64urlDecode(p)) as Partial<AgentReportTokenClaims>;
    if (
      typeof c.orgId !== 'string' || typeof c.accountId !== 'string' || typeof c.vmResourceId !== 'string' ||
      typeof c.spotOrgNonce !== 'string' || typeof c.kid !== 'string' || typeof c.jti !== 'string' ||
      typeof c.iat !== 'number' || typeof c.exp !== 'number' || typeof c.revocationEpoch !== 'number'
    ) {
      return { ok: false, reason: 'malformed' };
    }
    claims = c as AgentReportTokenClaims;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const sigErr = checkSignature(h, p, sig, claims.kid, key);
  if (sigErr) return { ok: false, reason: sigErr };
  if (claims.exp - claims.iat > AGENT_REPORT_TOKEN_MAX_TTL_SEC) return { ok: false, reason: 'ttl_too_long' };
  if (claims.exp <= nowSec) return { ok: false, reason: 'expired' };
  if (claims.iat > nowSec + SKEW_SEC) return { ok: false, reason: 'not_yet_valid' };
  // EXACT revocation epoch (codex BLOCKER-1): a self-signed token cannot survive a bump by claiming a FUTURE epoch;
  // a bump makes claims.revocationEpoch ≠ key.revocationEpoch → rejected. (The mint always copies the row's epoch.)
  if (claims.revocationEpoch !== key!.revocationEpoch) return { ok: false, reason: 'revoked' };
  // REBIND every authority claim to the agent_keys row (the scope-widen defense — the token NEVER selects a wider
  // tenant/box/account than its own row). A mismatch is a forged/widened token → reject, no tenant entry.
  if (
    claims.orgId !== key!.orgId || claims.accountId !== key!.accountId ||
    claims.vmResourceId !== key!.vmResourceId || claims.spotOrgNonce !== key!.spotOrgNonce
  ) {
    return { ok: false, reason: 'scope_mismatch' };
  }
  // REPLAY is the LAST gate (codex MAJOR-2): consult-AND-record the jti ONLY after every stateless/scope/revocation
  // check has passed, so a flood of self-signed scope_mismatch/revoked tokens with unique jtis cannot grow (or
  // pollute) the single-process replay cache. A token reaching here is otherwise-valid; a seen jti is a true replay.
  if (seenJti(claims.jti)) return { ok: false, reason: 'replayed' };
  return { ok: true, claims };
}

/**
 * Verify a bootstrap PoP ASSERTION (§2.3). exp ≤ 60s + single-use (jti replay cache) so a captured assertion
 * cannot be replayed off-box. The assertion is signed by the per-box key whose public verifier lives in the
 * registry; there is NO claim to cross-check here (the credential IS the identity — the service copies the
 * REGISTRY ROW into the minted token, never a body field, so the agent cannot widen its scope).
 */
export function verifyPopAssertion(
  assertion: string,
  key: AgentVerifierKey | null,
  nowSec: number,
  seenJti: (jti: string) => boolean,
): PopVerifyResult {
  const parts = assertion.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [h, p, sig] = parts;
  let claims: PopAssertionClaims;
  try {
    const c = JSON.parse(b64urlDecode(p)) as Partial<PopAssertionClaims>;
    if (typeof c.kid !== 'string' || typeof c.jti !== 'string' || typeof c.iat !== 'number' || typeof c.exp !== 'number') {
      return { ok: false, reason: 'malformed' };
    }
    claims = c as PopAssertionClaims;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const sigErr = checkSignature(h, p, sig, claims.kid, key);
  if (sigErr) return { ok: false, reason: sigErr };
  if (claims.exp - claims.iat > POP_ASSERTION_MAX_TTL_SEC) return { ok: false, reason: 'ttl_too_long' };
  if (claims.exp <= nowSec) return { ok: false, reason: 'expired' };
  if (claims.iat > nowSec + SKEW_SEC) return { ok: false, reason: 'not_yet_valid' };
  // REPLAY is the LAST gate (codex MAJOR-2): record the jti only after sig/exp/ttl pass, so a bad-sig/expired flood
  // cannot grow the single-process replay cache.
  if (seenJti(claims.jti)) return { ok: false, reason: 'replayed' };
  // NOTE: the PoP assertion carries no revocationEpoch — instant revoke at MINT time is enforced in the service
  // by re-reading the registry row's status/revocationEpoch (§2.3), so a captured assertion after a bump is dead.
  return { ok: true, claims };
}
