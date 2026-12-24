import { createHash, randomBytes } from 'node:crypto';

/**
 * PURE PKCE + anti-forgery helpers (RFC 7636 + OIDC state/nonce) for the SSO auth-code flow (AUTH-ARCHITECTURE
 * §3b). No I/O, trivially unit-testable (§3.6). The verifier NEVER leaves the server (stored in the pre-auth
 * session, sent to Entra `/token` only server-side — §4.3); only the S256 challenge goes to the browser via the
 * `/authorize` redirect, so a code interception cannot complete the exchange (T5: PKCE blocks code interception).
 */

/** base64url with no padding (RFC 7636 §A / RFC 4648 §5) — the on-the-wire form for the challenge. */
function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

/** A high-entropy code verifier (RFC 7636 §4.1: 43–128 chars of the unreserved set; base64url of 32 bytes = 43 chars). */
export function generateCodeVerifier(): string {
  return b64url(randomBytes(32));
}

/** The S256 challenge for a verifier (RFC 7636 §4.2): base64url(SHA-256(verifier)). This is what goes to Entra. */
export function codeChallengeS256(verifier: string): string {
  return b64url(createHash('sha256').update(verifier).digest());
}

/** A single-use, unguessable `state` (CSRF/replay guard, T5) — bound to the pre-auth session, checked at callback. */
export function generateState(): string {
  return b64url(randomBytes(24));
}

/** A single-use `nonce` bound into `/authorize`, echoed in the ID token, checked at callback (replay guard, T5). */
export function generateNonce(): string {
  return b64url(randomBytes(24));
}

/**
 * Build the Entra `/authorize` URL for the auth-code + PKCE flow (§3b step 1). Multi-tenant: `authority` is the
 * `common`/`organizations` endpoint; the tenant is pinned at the CALLBACK by the token `tid` (T5), not here.
 * `response_type=code`, S256 challenge, state + nonce. Scopes include the backend-API scope so the exchange yields
 * an OBO-ready access token (§3b step 1). `prompt=select_account` avoids a silent wrong-account SSO.
 */
export function buildAuthorizeUrl(input: {
  authority: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  nonce: string;
  codeChallenge: string;
}): string {
  const base = input.authority.replace(/\/+$/, '') + '/oauth2/v2.0/authorize';
  const url = new URL(base);
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', input.scopes.join(' '));
  url.searchParams.set('state', input.state);
  url.searchParams.set('nonce', input.nonce);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}
