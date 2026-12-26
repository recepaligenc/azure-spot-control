/**
 * PURE domain — the per-source webhook auth verifiers (design §4.1, PROVIDER-HONEST; codex B1 + R2-M3).
 *
 * Azure Event Grid native delivery CANNOT compute a per-delivery body-HMAC, so the auth model is one of:
 *  - `eventgrid-entra`  → validate the Entra JWT CLAIMS (issuer + tenant + pinned audience + expiry + the
 *                          AUTHORIZED SENDER azp/appid). Signature/JWKS verification is an I/O concern done at the
 *                          edge against a (mockable) JWKS; the pure CLAIM checks live here and are unit-tested.
 *  - `eventgrid-secret` → a timing-safe compare of a static per-source secret (a SHARED secret, NOT a body HMAC).
 *  - `hmac-relay`       → an HMAC-SHA256 over the delivery time and the body together (GATE-D; only behind a customer-side signing relay).
 *
 * Every verifier FAILS CLOSED on missing/blank/garbage material. Secret material is never logged (§5.3).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Constant-time string compare that never throws on a length mismatch (pads to equal length first). */
function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  // compare a fixed-length digest of each so the lengths always match (avoids a length-leak AND timingSafeEqual throw)
  const ad = createHmac('sha256', 'cmp').update(ab).digest();
  const bd = createHmac('sha256', 'cmp').update(bb).digest();
  return timingSafeEqual(ad, bd);
}

/** The two header names a sender may present the static secret under. Both stay accepted. */
export const STATIC_SECRET_HEADERS = ['x-spot-secret', 'x-idlezero-secret'] as const;

/**
 * The ONE secret a delivery presents, settled before any comparison. Either name alone, or both with the identical value;
 * two different values are refused, so nobody can offer one guess per name. A header sent twice reaches us joined with a
 * comma and therefore matches no secret; a list is refused outright.
 */
export function presentedStaticSecret(headers: Record<string, unknown>): string | undefined {
  const sent = STATIC_SECRET_HEADERS.map((name) => headers[name]).filter((v) => v !== undefined);
  if (sent.length === 0 || sent.some((v) => typeof v !== 'string' || v !== sent[0])) return undefined;
  return sent[0] as string;
}

/**
 * eventgrid-secret: the presented static secret must equal the source's stored secret. A blank EXPECTED secret can
 * never match anything (a misconfigured source fails closed), and a missing presented secret is rejected.
 */
export function verifyStaticSecret(expected: string, presented: string | undefined | null): boolean {
  if (!expected) return false; // misconfigured source → matches nothing
  if (!presented) return false; // no credential presented → fail closed
  return constantTimeEquals(expected, presented);
}

/** Unix seconds as plain digits. Digits only, so the "." after the time in the signed text can never be part of it. */
const RELAY_TIMESTAMP = /^[1-9][0-9]{0,11}$/;

/**
 * hmac-relay: verify `v2=<hex HMAC-SHA256 of "v2." + timestamp + "." + raw body>` against the relay key, timing-safe.
 * The time is inside the signature, so a captured delivery cannot be sent again with a fresh one (SEC-P2-017). The
 * older `v1=` form signed the body alone and is refused. An empty body is refused too: the edge hands over an empty
 * buffer when the raw bytes are missing, and a signature over nothing must not vouch for a separately parsed body.
 */
export function verifyRelayHmac(
  rawBody: Buffer,
  timestampHeader: string | undefined | null,
  signatureHeader: string | undefined | null,
  key: string,
): boolean {
  if (!key || rawBody.length === 0) return false;
  if (typeof timestampHeader !== 'string' || !RELAY_TIMESTAMP.test(timestampHeader)) return false;
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('v2=')) return false;
  const expected = createHmac('sha256', key).update(`v2.${timestampHeader}.`).update(rawBody).digest('hex');
  // compared over equal-length digests, so a cut or empty signature is refused without throwing
  return constantTimeEquals(expected, signatureHeader.slice('v2='.length));
}

/** The pinned Entra validation parameters for a source (configured at registration; never user-controlled per request). */
export interface EntraPin {
  issuer: string;
  tenantId: string;
  audience: string; // the app's pinned appId/audience
  authorizedAppIds: string[]; // the Event-Grid principal(s) the source was registered with (azp/appid must match)
}

/** The CLAIMS extracted from a (signature-verified at the edge) Entra JWT — the pure validator's input. */
export interface EntraClaims {
  iss: string;
  tid: string;
  aud: string;
  azp?: string; // authorized party (the calling app) — preferred sender identity
  appid?: string; // v1 app id — fallback sender identity
  exp: number; // unix seconds
}

export type EntraReason = 'issuer' | 'tenant' | 'audience' | 'expired' | 'unauthorized-sender';
export type EntraResult = { ok: true } | { ok: false; reason: EntraReason };

/**
 * Validate Entra JWT claims against the source's pin (codex R2-M3). Token VALIDITY (right audience) is NOT enough —
 * the AUTHORIZED SENDER (azp/appid) must be one the source was registered with, else a valid-audience token from any
 * principal in the tenant would pass. Checked order: issuer → tenant → audience → expiry → authorized sender.
 */
export function verifyEntraClaims(claims: EntraClaims, pin: EntraPin, nowMs: number): EntraResult {
  if (claims.iss !== pin.issuer) return { ok: false, reason: 'issuer' };
  if (claims.tid !== pin.tenantId) return { ok: false, reason: 'tenant' };
  if (claims.aud !== pin.audience) return { ok: false, reason: 'audience' };
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= nowMs) return { ok: false, reason: 'expired' };
  const sender = claims.azp ?? claims.appid;
  if (!sender || !pin.authorizedAppIds.includes(sender)) return { ok: false, reason: 'unauthorized-sender' };
  return { ok: true };
}
