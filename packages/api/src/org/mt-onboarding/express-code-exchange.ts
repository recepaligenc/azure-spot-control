import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { CONNECT_LIMITS } from './connect-time-limits';

/**
 * PURE (§3.6) — the AUTHORIZATION-CODE leg of express connect: what we send the customer to, what we are willing
 * to believe when they come back, and what we are willing to believe the token endpoint told us.
 *
 * WHY IT EXISTS, and why it did not until now. `express-signin.ts:25` records the deliberate absence: the sign-in
 * asked only for an identity token, because "exchanging a code would require holding a client secret and would
 * obtain an access token we have no use for — more custody, more blast radius, for nothing". That was true while
 * the platform did not read the customer's Azure. The owner reversed it on 2026-09-10 (EXPRESS-TOKEN-CUSTODY,
 * approved `CUSTODY=ONAY; REFRESH=EVET`) so the express route could complete, and this is the leg that reversal
 * requires. The earlier reasoning is not wrong — it is the cost that was accepted.
 *
 * PURE ON PURPOSE. Every check below decides whether to trust something that arrived from outside, and those are
 * exactly the decisions worth testing exhaustively rather than observing through an integration. Nothing here
 * performs a request; the caller does the I/O and brings the answer back for judgement.
 */

/** How long an authorization request stays answerable. Same reasoning as the consent leg: one sitting, or start again. */
export const CODE_STATE_TTL_MS = CONNECT_LIMITS.expressCodeLegMs;

/**
 * The ONE Azure permission this token is requested for.
 *
 * It is a bound worth stating rather than a formality: with a refresh token in play the token's LIFETIME is no
 * longer bounded, so what it can DO is the only bound left. `user_impersonation` on ARM is what discovery and the
 * role write need and nothing wider was asked for.
 */
export const ARM_USER_IMPERSONATION = 'https://management.azure.com/user_impersonation';

/**
 * Requested BECAUSE the owner chose it, and marked so nobody later reads it as an accident.
 *
 * `offline_access` is what makes Entra return a refresh token. I recommended against asking for one — an access
 * token expires in about an hour, so custody of one is bounded by that, whereas a refresh token mints fresh access
 * until it is revoked. The owner chose it for the interrupted-wizard case with that cost stated
 * (`CUSTODY=ONAY; REFRESH=EVET`). Removing this string is how you would undo that decision; it should not happen
 * by accident.
 */
export const OFFLINE_ACCESS = 'offline_access';

/** Identity routing requests no resource permission or refresh token; ARM authorization is a separate leg. */
export type CodePurpose = 'identity' | 'arm';
export const codeScopes = (purpose: CodePurpose = 'arm'): string => purpose === 'identity'
  ? 'openid profile' : `openid profile ${ARM_USER_IMPERSONATION} ${OFFLINE_ACCESS}`;

/** A single-use anti-CSRF `state`. The only thing binding a callback to a request we made. */
export const newCodeState = (): string => randomBytes(32).toString('base64url');

/**
 * A PKCE verifier, and yes it is worth having even with a confidential client.
 *
 * The client secret proves WE are exchanging the code; PKCE proves the exchange belongs to the same browser
 * session that started it. They defend different things, and a code intercepted in the redirect is exactly the
 * case the secret alone does not cover.
 */
export const newCodeVerifier = (): string => randomBytes(32).toString('base64url');

/** The challenge Entra stores against the request; only the holder of the verifier can complete it. */
export const codeChallengeFor = (verifier: string): string =>
  createHash('sha256').update(verifier).digest('base64url');

export interface AuthorizationUrlInput {
  /** `common` for identity routing; a resolved Azure directory for resource authorization. */
  tenantId: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  nonce?: string;
  purpose?: CodePurpose;
  /** Reuse Microsoft's existing session on a verified identity-to-ARM continuation. */
  selectAccount?: boolean;
  /**
   * W5 (2026-10-04): the account Microsoft already verified on the previous leg, so a browser holding several
   * Microsoft accounts does not show the account picker again. A HINT only — Microsoft still authenticates, and the
   * callback still checks the directory and, where pinned, the account.
   */
  loginHint?: string;
}

/**
 * Where to send the customer.
 *
 * Identity-only common sign-in accepts both Microsoft account types. A verified organizational identity or an
 * explicitly resolved directory supplies the tenant for the separate ARM permission request.
 */
export function buildAuthorizationUrl(input: AuthorizationUrlInput): string {
  const u = new URL(`https://login.microsoftonline.com/${encodeURIComponent(input.tenantId)}/oauth2/v2.0/authorize`);
  u.searchParams.set('client_id', input.clientId);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('redirect_uri', input.redirectUri);
  u.searchParams.set('response_mode', 'query');
  u.searchParams.set('scope', codeScopes(input.purpose));
  u.searchParams.set('state', input.state);
  u.searchParams.set('code_challenge', input.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  if (input.nonce) u.searchParams.set('nonce', input.nonce);
  if (input.selectAccount !== false) u.searchParams.set('prompt', 'select_account');
  if (input.loginHint && isLoginHint(input.loginHint)) u.searchParams.set('login_hint', input.loginHint);
  return u.toString();
}

/** A sign-in name Microsoft can use as a hint: one address-shaped token, no spaces or control characters. */
export function isLoginHint(value: string): boolean {
  return value.length <= 256 && /^[^\s@]+@[^\s@]+$/.test(value)
    && [...value].every(char => { const code = char.charCodeAt(0); return code > 31 && code !== 127; });
}

export interface PendingCodeRequest {
  state: string;
  /** The directory this request was pinned to. A code from anywhere else is somebody else's customer. */
  expectedTenantId: string;
  issuedAtMs: number;
  consumedAt: Date | null;
}

export interface CodeCallbackParams {
  code?: string;
  state?: string;
  error?: string;
  error_description?: string;
}

export type CodeCallbackVerdict =
  | { ok: true; code: string }
  | {
      ok: false;
      reason: 'state-missing' | 'state-mismatch' | 'state-consumed' | 'state-expired' | 'declined' | 'code-missing';
      /** True when the customer refused rather than something going wrong — a different thing to tell them. */
      declined: boolean;
    };

/**
 * Is this callback one we asked for, and did it bring a code?
 *
 * Mirrors `verifyConsentCallback` deliberately: the same three failures exist here and answering them differently
 * in two places is how one of them ends up weaker than the other.
 */
export function verifyCodeCallback(
  pending: PendingCodeRequest | null,
  params: CodeCallbackParams,
  nowMs: number,
): CodeCallbackVerdict {
  if (!params.state) return { ok: false, reason: 'state-missing', declined: false };
  if (!pending) return { ok: false, reason: 'state-mismatch', declined: false };
  if (!constantTimeEquals(pending.state, params.state)) {
    return { ok: false, reason: 'state-mismatch', declined: false };
  }
  if (pending.consumedAt) return { ok: false, reason: 'state-consumed', declined: false };
  if (nowMs - pending.issuedAtMs > CODE_STATE_TTL_MS) {
    return { ok: false, reason: 'state-expired', declined: false };
  }
  // Entra returns here on refusal too, with `error=access_denied`. A refusal that read as success would be the
  // consent-bypass this repo already refuses in another place.
  if (params.error) return { ok: false, reason: 'declined', declined: true };
  if (!params.code) return { ok: false, reason: 'code-missing', declined: false };
  return { ok: true, code: params.code };
}

/** What the token endpoint returns, as far as we are willing to believe it. */
export interface TokenGrant {
  accessToken: string;
  /** Null when Entra returned none — possible even having asked, and not a reason to fail the exchange. */
  refreshToken: string | null;
  expiresAt: Date;
  scope: string;
  /** Required and validated by the authorization-code consumer, absent on app/refresh grants. */
  idToken?: string;
}

export type TokenVerdict =
  | { ok: true; grant: TokenGrant }
  | { ok: false; reason: string };

/**
 * Judge the token endpoint's answer.
 *
 * A TYPE CHECK IS NOT A VALIDITY CHECK, which is the point of doing this at all. Every field below can arrive
 * present and of the right type and still be unusable — an empty access token, an `expires_in` of zero, a string
 * where a number belongs (Entra has been known to send both), a negative lifetime. Each is decided here rather
 * than discovered at the first ARM call, where the failure would be a confusing 401 instead of a clear refusal.
 *
 * `refresh_token` absent is NOT an error: asking for `offline_access` does not guarantee one, and failing the
 * exchange over it would strand a customer who could otherwise finish. It is recorded as null and the flow
 * continues on the access token alone — the wizard then behaves as it would have under the no-refresh shape.
 */
export function readTokenResponse(body: unknown, nowMs: number): TokenVerdict {
  if (!body || typeof body !== 'object') return { ok: false, reason: 'token endpoint returned no object' };
  const b = body as Record<string, unknown>;

  if (typeof b.error === 'string' && b.error) {
    /**
     * The error CODE is passed through only if it looks like one, and the description never is.
     *
     * Leaving out the description was right and not enough: `error` itself is text from a remote endpoint, and
     * this string ends up in an exception whose stack the platform's filter logs in full. A hostile or
     * misbehaving endpoint could therefore write whatever it liked into our logs — including something that
     * looks like a credential (independent review, 2026-09-10). Entra's codes are a small lowercase vocabulary,
     * so anything outside that shape is reported as unrecognised rather than echoed.
     */
    const code = /^[a-z_]{1,64}$/.test(b.error) ? b.error : 'unrecognised';
    return { ok: false, reason: `token endpoint refused the exchange (${code})` };
  }

  const access = typeof b.access_token === 'string' ? b.access_token.trim() : '';
  if (!access) return { ok: false, reason: 'token endpoint returned no access token' };

  // Accepts a number or a numeric string — both have been observed — but never a value that is not a usable
  // number of seconds. `Number('')` is 0 and `Number(null)` is 0, so the emptiness check has to come first.
  const raw = b.expires_in;
  const seconds = typeof raw === 'number' ? raw
    : typeof raw === 'string' && raw.trim() !== '' ? Number(raw)
      : Number.NaN;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return { ok: false, reason: 'token endpoint gave no usable expiry' };
  }
  /**
   * ...and the RESULTING INSTANT has to be usable too, which is a different question from the number being
   * finite and positive. `expires_in: 1e13` is both, and produces an Invalid Date; `Number.MIN_VALUE` is both,
   * and produces a token that expired before it arrived. A ceiling of 24 hours is far above any access-token
   * lifetime Entra issues and far below anything that could be a date bug.
   */
  const expiresAt = new Date(nowMs + seconds * 1000);
  if (!Number.isFinite(expiresAt.getTime()) || seconds > 24 * 60 * 60) {
    return { ok: false, reason: 'token endpoint gave an expiry we do not believe' };
  }

  const refresh = typeof b.refresh_token === 'string' && b.refresh_token.trim() ? b.refresh_token.trim() : null;
  const scope = typeof b.scope === 'string' && b.scope.trim() ? b.scope.trim() : ARM_USER_IMPERSONATION;

  return {
    ok: true,
    grant: { accessToken: access, refreshToken: refresh, expiresAt, scope,
      ...(typeof b.id_token === 'string' ? { idToken: b.id_token } : {}) },
  };
}

/** Constant-time compare that never throws on a length difference. */
function constantTimeEquals(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}
