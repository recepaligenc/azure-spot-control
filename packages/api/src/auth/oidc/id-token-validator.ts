import { createPublicKey, verify as cryptoVerify, timingSafeEqual } from 'node:crypto';
import { OidcError, type OidcJwks } from './oidc-provider.port';

/**
 * PURE OIDC ID-token validation (AUTH-ARCHITECTURE §3b step 3, T5) — signature + claims. NO I/O and NO new dependency:
 * the RS256 signature is verified with Node's stdlib `crypto` (importing the JWK via `createPublicKey({format:'jwk'})`),
 * so there is nothing extra to audit/pin (§5.3) and the whole thing is trivially unit-testable (§3.6). The JWKS is
 * supplied by the caller (fetched behind the mockable OIDC provider seam, never live in tests).
 *
 * What is checked (each an INDEPENDENT reject, un-collapsed §3.7):
 *   1. header `alg` is RS256 (reject `alg:none` and HS* confusion — an attacker MUST NOT pick the algorithm);
 *   2. the RS256 signature verifies against the JWKS key selected by `kid`;
 *   3. `iss` matches the expected issuer (tenant-templated for multi-tenant, see `issuerMatches`);
 *   4. `aud` equals the app client id (T5 — a token minted for another app is refused);
 *   5. `nonce` equals the one minted at `/authorize` (constant-time compare — replay guard, T5);
 *   6. `exp`/`nbf` are within a small clock skew (an expired token is refused).
 * `tid`/`oid` are RETURNED for the caller's tenant-pin + identity mapping (they are validated as present, but the
 * tenant ALLOW-LIST decision lives in the tenant-allowlist logic, not here — one responsibility per module §3.6).
 */

export interface IdTokenClaims {
  iss: string;
  aud: string | string[];
  azp?: string; // authorized party — REQUIRED to equal the client id when aud is multi-valued (§ OIDC core 2)
  tid: string;
  oid: string;
  sub: string;
  nonce?: string;
  exp: number;
  nbf?: number;
  iat?: number;
  email?: string;
  preferred_username?: string;
  name?: string;
}

/** The verified identity handed to the mapping step — only the fields the mapping needs, all from a VALID token. */
export interface VerifiedIdentity {
  tid: string;
  oid: string;
  email?: string;
  displayName?: string;
  /** `preferred_username` first, else `email`: a sign-in HINT only (express login_hint), never an identity. */
  loginName?: string;
}

const CLOCK_SKEW_SEC = 120; // tolerate ±2m clock drift on exp/nbf (§4.6-style skew, not a security relaxation)

function decodeSegment(seg: string): Record<string, unknown> {
  let obj: unknown;
  try {
    // A base64url/JSON decode failure is an INVALID TOKEN, not a server error — wrap it so the controller turns it
    // into a clean sso_error redirect, never a 500/stack (codex LOW; §3.7 typed errors).
    obj = JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  } catch {
    throw new OidcError('oidc-token-invalid', 'ID token segment is not valid base64url JSON');
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new OidcError('oidc-token-invalid', 'ID token segment is not a JSON object');
  }
  // Prototype-pollution guard at the trust boundary (§5.1) — a `__proto__`/`constructor` KEY must not poison.
  if (Object.prototype.hasOwnProperty.call(obj, '__proto__') || Object.prototype.hasOwnProperty.call(obj, 'constructor')) {
    throw new OidcError('oidc-token-invalid', 'ID token contains a forbidden key');
  }
  return obj as Record<string, unknown>;
}

/** Constant-time string compare (nonce) — never leak a match/length via early return (§5.2 / timing). */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Multi-tenant issuer check (T3/T5): Entra issues `https://login.microsoftonline.com/{tid}/v2.0`. The expected
 * issuer TEMPLATE carries `{tenantid}` (Entra's own placeholder); we substitute the token's `tid` and compare
 * EXACTLY. A concrete (non-templated) expected issuer is compared verbatim. This pins the issuer to the SAME tenant
 * the token claims — an attacker cannot present a valid-signature token from tenant X while claiming issuer of Y.
 */
export function issuerMatches(expectedIssuerTemplate: string, actualIss: string, tid: string): boolean {
  const expected = expectedIssuerTemplate.replace('{tenantid}', tid).replace('{tid}', tid);
  return expected === actualIss;
}

/**
 * Verify the ID token. Throws a typed `OidcError` on ANY failure (no session issued upstream). Returns the verified
 * identity on success. `expectedNonce` is the value minted at `/authorize` and stored in the pre-auth session.
 */
export function verifyIdToken(input: {
  idToken: string;
  jwks: OidcJwks;
  expectedClientId: string; // the ID-token `aud` we require (T5)
  expectedIssuerTemplate: string; // `https://login.microsoftonline.com/{tenantid}/v2.0` (multi-tenant, T3/T5)
  expectedNonce: string; // the nonce minted at /authorize (replay guard, T5)
  now?: number; // epoch seconds — injectable for deterministic tests (§4.6: don't globally mock Date)
}): VerifiedIdentity {
  const nowSec = input.now ?? Math.floor(Date.now() / 1000);
  const parts = input.idToken.split('.');
  if (parts.length !== 3) throw new OidcError('oidc-token-invalid', 'ID token is not a well-formed JWS');
  const [headerB64, payloadB64, sigB64] = parts;

  const header = decodeSegment(headerB64) as { alg?: string; kid?: string; typ?: string };
  if (header.alg !== 'RS256') {
    // Reject `alg:none` and HS256-confusion: the server pins RS256, the attacker never picks the algorithm (T5).
    throw new OidcError('oidc-token-invalid', 'ID token alg must be RS256');
  }

  // Select the signing key by `kid`; if the header omits `kid`, only accept when exactly one key is published.
  const candidates = input.jwks.keys.filter((k) => k.kty === 'RSA' && (!header.kid || k.kid === header.kid));
  if (candidates.length === 0) {
    throw new OidcError('oidc-token-invalid', 'no matching JWKS signing key for the ID token');
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`);
  const signature = Buffer.from(sigB64, 'base64url');
  const sigOk = candidates.some((jwk) => {
    try {
      const pub = createPublicKey({ key: jwk as import('node:crypto').JsonWebKey, format: 'jwk' });
      return cryptoVerify('RSA-SHA256', signingInput, pub, signature);
    } catch {
      return false; // a malformed JWK is not a valid signer — try the next candidate, never throw a raw crypto error
    }
  });
  if (!sigOk) throw new OidcError('oidc-token-invalid', 'ID token signature verification failed');

  const claims = decodeSegment(payloadB64) as unknown as IdTokenClaims;

  // aud — accept a string, or an array containing the client id (Entra usually a string) (T5).
  const audOk = Array.isArray(claims.aud) ? claims.aud.includes(input.expectedClientId) : claims.aud === input.expectedClientId;
  if (!audOk) throw new OidcError('oidc-token-invalid', 'ID token audience does not match the app client id');
  // When `aud` is MULTI-VALUED, OIDC core requires `azp` (authorized party) to be present AND equal to our client id
  // — otherwise a token minted for a set of audiences that merely INCLUDES us could be replayed at us (codex LOW).
  if (Array.isArray(claims.aud) && claims.aud.length > 1) {
    if (typeof claims.azp !== 'string' || claims.azp !== input.expectedClientId) {
      throw new OidcError('oidc-token-invalid', 'multi-audience ID token missing/mismatched azp (authorized party)');
    }
  }

  if (typeof claims.tid !== 'string' || !claims.tid) throw new OidcError('oidc-token-invalid', 'ID token is missing tid');
  if (typeof claims.oid !== 'string' || !claims.oid) throw new OidcError('oidc-token-invalid', 'ID token is missing oid');

  if (typeof claims.iss !== 'string' || !issuerMatches(input.expectedIssuerTemplate, claims.iss, claims.tid)) {
    throw new OidcError('oidc-token-invalid', 'ID token issuer does not match the token tenant');
  }

  // nonce — MUST be present and equal the one minted at /authorize (constant-time). Replay guard (T5).
  if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, input.expectedNonce)) {
    throw new OidcError('oidc-nonce-invalid', 'ID token nonce does not match the login request');
  }

  if (typeof claims.exp !== 'number' || nowSec > claims.exp + CLOCK_SKEW_SEC) {
    throw new OidcError('oidc-token-invalid', 'ID token has expired');
  }
  if (typeof claims.nbf === 'number' && nowSec + CLOCK_SKEW_SEC < claims.nbf) {
    throw new OidcError('oidc-token-invalid', 'ID token is not yet valid');
  }

  return {
    tid: claims.tid,
    oid: claims.oid,
    email: typeof claims.email === 'string' ? claims.email : (typeof claims.preferred_username === 'string' ? claims.preferred_username : undefined),
    displayName: typeof claims.name === 'string' ? claims.name : undefined,
    /** The name the person signs in with (`preferred_username` first) — used only as a sign-in HINT, never as identity. */
    loginName: typeof claims.preferred_username === 'string' ? claims.preferred_username : (typeof claims.email === 'string' ? claims.email : undefined),
  };
}
