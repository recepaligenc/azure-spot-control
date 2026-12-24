import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Activator token verification (design §3.1.1) — the NON-session org authority. `/v1/wake` has no session, so the
 * org is NEVER scanned/guessed: a signed JWT carries `{orgId, accountId, kid, jti, iat, exp}` and the token's
 * orgId/accountId ARE the authority (the request body never sets the tenant). The MVP primitive is a signed
 * short-lived JWT (HMAC over a per-connector kid secret — §9 Q2 default; mTLS is the owner alternative).
 *
 * This module verifies the CRYPTO + structural claims (signature · exp · replay window · revocationEpoch). The
 * ORG/ACCOUNT-active checks (suspendedAt, account belongs to org, runtime cred not revoked) are layered ON TOP in
 * the service — codex MAJOR: kid-valid alone is NOT enough; a suspended org/account must not keep waking.
 */
export interface ActivatorTokenClaims {
  orgId: string;
  accountId: string;
  kid: string;
  jti: string; // replay nonce
  iat: number; // issued-at (unix seconds)
  exp: number; // expiry (unix seconds)
  revocationEpoch: number; // monotonic; a bump invalidates all live tokens for the connector (immediate revocation)
}
/**
 * A registered connector signing key (the GLOBAL `activator_keys` registry — the only global read on this path).
 *
 * Carries the row's AUTHORITY BINDING ({orgId, accountId}) — NOT just the verifier — because the MVP primitive is a
 * SYMMETRIC HMAC: the same per-connector secret that the server verifies ALSO signs the token, so a compromised
 * connector could self-sign a token claiming a DIFFERENT org/account. The verifier therefore REBINDS the token's
 * {orgId, accountId} to THIS row (exact equality) and the service derives the tenant from the ROW, never the token
 * payload (mirrors the M9.1 BLOCKER-1 rebind in `mt-agent/agent-token.ts`). Without this, holding org A's connector
 * secret lets an attacker sign `{kid:A, orgId:B}` and — since org B + account B exist — wake/write into `o_B_*`.
 * In an asymmetric upgrade the connector can't sign at all, making the rebind defense-in-depth; it holds regardless.
 */
export interface ActivatorKeyRecord {
  kid: string;
  orgId: string; // the org this connector is enrolled for — the token's orgId MUST equal this (the scope-widen defense)
  accountId: string; // the account this connector is enrolled for — the token's accountId MUST equal this
  secret: string; // the HMAC secret for the MVP signed-JWT primitive (a public key for an asymmetric upgrade)
  enabled: boolean;
  revocationEpoch: number; // the CURRENT epoch — a token whose epoch ≠ this is revoked (exact, not just `<`)
}

export type TokenRejectReason =
  | 'malformed'
  | 'kid_unknown' // kid not in the registry
  | 'kid_disabled' // kid disabled/removed
  | 'bad_signature'
  | 'expired'
  | 'not_yet_valid' // iat in the future beyond skew
  | 'replayed' // jti seen inside the window
  | 'scope_mismatch' // a token claim (orgId/accountId) ≠ the activator_keys row binding (a self-signed widened token)
  | 'revoked'; // token revocationEpoch ≠ the key's current epoch (a bump invalidates all live tokens)
export type TokenVerifyResult = { ok: true; claims: ActivatorTokenClaims } | { ok: false; reason: TokenRejectReason };

const REPLAY_WINDOW_SEC = 60; // ±60s (design §3.1.1)

function b64urlDecode(s: string): string {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}
function b64url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Sign a claims set into a compact JWS (HS256) — TEST/connector helper; the connector mints these in the field. */
export function signActivatorToken(claims: ActivatorTokenClaims, secret: string): string {
  const header = b64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: claims.kid })));
  const payload = b64url(Buffer.from(JSON.stringify(claims)));
  const sig = b64url(createHmac('sha256', secret).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}

/**
 * Verify a token's CRYPTO + structural claims against a key record + a replay-seen predicate. PURE w.r.t. infra:
 * the key lookup + the "have I seen this jti" check are passed in (the service backs them with the registry +
 * an in-memory replay cache). `nowSec` is injected so the check is deterministic in tests.
 */
export function verifyActivatorToken(
  token: string,
  key: ActivatorKeyRecord | null,
  nowSec: number,
  seenJti: (jti: string) => boolean,
): TokenVerifyResult {
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [h, p, sig] = parts;
  let claims: ActivatorTokenClaims;
  try {
    const claimsRaw = JSON.parse(b64urlDecode(p)) as Partial<ActivatorTokenClaims>;
    if (
      typeof claimsRaw.orgId !== 'string' || typeof claimsRaw.accountId !== 'string' || typeof claimsRaw.kid !== 'string' ||
      typeof claimsRaw.jti !== 'string' || typeof claimsRaw.iat !== 'number' || typeof claimsRaw.exp !== 'number' ||
      typeof claimsRaw.revocationEpoch !== 'number'
    ) {
      return { ok: false, reason: 'malformed' };
    }
    claims = claimsRaw as ActivatorTokenClaims;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!key) return { ok: false, reason: 'kid_unknown' };
  if (key.kid !== claims.kid) return { ok: false, reason: 'kid_unknown' };
  if (!key.enabled) return { ok: false, reason: 'kid_disabled' };

  // signature — constant-time compare (never a `===` on a secret-derived value).
  const expected = b64url(createHmac('sha256', key.secret).update(`${h}.${p}`).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };

  // expiry + not-yet-valid (small skew via the replay window) + revocation epoch + scope-rebind, THEN replay last.
  if (claims.exp <= nowSec) return { ok: false, reason: 'expired' };
  if (claims.iat > nowSec + REPLAY_WINDOW_SEC) return { ok: false, reason: 'not_yet_valid' };
  if (Math.abs(nowSec - claims.iat) > REPLAY_WINDOW_SEC && claims.iat < nowSec) {
    // iat too far in the past is fine ONLY while exp still in the future — exp already gates that; but a replayed
    // jti within the window is the real defense, checked next.
  }
  // EXACT revocation epoch (design §3.1.1 step 3 — the epoch "matches"): a self-signed token cannot survive a bump
  // by claiming a FUTURE epoch (the old `<` check let `revocationEpoch:999` through); a bump makes
  // claims.revocationEpoch ≠ key.revocationEpoch → revoked. The mint always copies the row's current epoch.
  if (claims.revocationEpoch !== key.revocationEpoch) return { ok: false, reason: 'revoked' };
  // REBIND the tenant claims to the activator_keys row (the scope-widen defense — a connector's kid can wake ONLY
  // its OWN org/account, never a wider one). A mismatch is a forged/widened token → reject, NO org entry. This is
  // the structural cross-org breach close: a stolen connector secret signing `{kid:A, orgId:B}` is rejected here
  // BEFORE the service ever calls orgStore.for(B) (mirrors mt-agent/agent-token.ts:136-141, codex BLOCKER).
  if (claims.orgId !== key.orgId || claims.accountId !== key.accountId) {
    return { ok: false, reason: 'scope_mismatch' };
  }
  // REPLAY is the LAST gate: consult-AND-record the jti only after every stateless/scope/revocation check passes, so
  // a flood of self-signed scope_mismatch/revoked tokens with unique jtis cannot grow the single-process replay cache.
  if (seenJti(claims.jti)) return { ok: false, reason: 'replayed' };
  return { ok: true, claims };
}
