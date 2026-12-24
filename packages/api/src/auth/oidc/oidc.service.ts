import { Inject, Injectable, Logger } from '@nestjs/common';
import { SsoConfigService } from './sso-config.service';
import { OidcIdentityMapper, type MappedPrincipal } from './oidc-identity-mapper.service';
import { resolveTenant } from './tenant-allowlist';
import { verifyIdToken } from './id-token-validator';
import { buildAuthorizeUrl, codeChallengeS256, generateCodeVerifier, generateNonce, generateState } from './pkce';
import { OIDC_PROVIDER, OidcError, type OidcProvider } from './oidc-provider.port';

/** The single-use anti-forgery material minted at start, stored in the pre-auth session, echoed at callback. */
export interface PendingOidcState {
  state: string;
  nonce: string;
  pkceVerifier: string;
  createdAt: number;
  personal?: boolean;
}

export interface OidcStartResult {
  authorizeUrl: string;
  pending: PendingOidcState;
}

/** The pre-auth OIDC state must be consumed within this window (single-use anyway; this bounds a stale-session replay). */
const PENDING_TTL_MS = 10 * 60 * 1000; // 10 minutes — an auth-code flow completes in seconds

/**
 * The OBO subject material a successful callback yields (AUTH-ARCHITECTURE §3b step 1 / §3d, W4) — the backend-API
 * access token (aud = this backend API) the OBO exchange will use, plus its expiry + the user's tid/oid. Returned to
 * the controller ONLY so it can capture it into the in-memory, session-bound OBO cache (never persisted, never
 * returned to the browser, §4.4). An ID token can NOT be an OBO subject — this is the ACCESS token.
 */
export interface OboSubjectMaterial {
  accessToken: string;
  expiresAt: number; // epoch ms — the OBO cache TTL is capped at this
  tid: string;
  oid: string;
}

/** The result of a successful callback: the app principal + (when present) the OBO subject material to cache. */
export interface OidcCallbackResult {
  principal: MappedPrincipal;
  oboSubject?: OboSubjectMaterial;
  personal?: boolean;
  mfaVerified?: boolean;
}

/**
 * The SSO orchestration (AUTH-ARCHITECTURE §3b, W3). Two entry points, both keeping ALL secret-adjacent material
 * (PKCE verifier, tokens) server-side (§4.3):
 *
 *  - `start()` mints state+nonce+PKCE, returns the Entra `/authorize` URL + the pending state to stash in the
 *    session. Pure w.r.t. I/O (only reads config); the controller writes the session + redirects.
 *  - `handleCallback()` validates state (CSRF/replay) + nonce + PKCE, exchanges the code through the real Entra transport (mocked by isolated tests), validates the ID token (signature/iss/aud/tid/nonce/exp), pins the tenant (multi-tenant allow-list →
 *    org, T3/T5), and maps the identity → app user + org + role. Returns the principal the controller issues a
 *    session for. Throws a typed `OidcError` on EVERY failure — so the controller never issues a session on a bad
 *    state/nonce/PKCE/token/tenant/replay (the §5.5 negatives), and no side effect runs.
 *
 * The code exchange yields a BACKEND-API access token (§3b step 1) which we retain but do not use in W3 — it is the
 * OBO subject a later wave (W4) needs; an ID token can NOT be an OBO subject (codex).
 */
@Injectable()
export class OidcService {
  private readonly logger = new Logger(OidcService.name);

  constructor(
    private readonly cfg: SsoConfigService,
    private readonly mapper: OidcIdentityMapper,
    @Inject(OIDC_PROVIDER) private readonly provider: OidcProvider,
  ) {}

  /** Whether SSO is enabled for this deployment (the reversible flag → local-only when off). */
  /** The controller's status route renders the sign-in button from this — the same rule the flow itself enforces. */
  personalSignInEnabled(): boolean {
    return this.cfg.personalSignInEnabled();
  }

  enabled(): boolean {
    return this.cfg.enabled();
  }

  /** Build the `/authorize` redirect + the pending anti-forgery state to bind to the pre-auth session (§3b step 1). */
  start(personal = false): OidcStartResult {
    const c = this.cfg.config();
    if (personal) {
      if (!this.cfg.personalSignInEnabled()) throw new OidcError('oidc-disabled', 'Individual Microsoft sign-in is disabled');
      c.enabled = true;
      c.authority = 'https://login.microsoftonline.com/common';
      c.scopes = ['openid', 'profile', 'email'];
    }
    if (!c.enabled) throw new OidcError('oidc-disabled', 'SSO is disabled on this deployment');
    if (!c.clientId || !c.redirectUri) {
      throw new OidcError('oidc-disabled', 'SSO is not fully configured (client id / redirect uri)');
    }
    // The backend-API scope is REQUIRED so the code exchange yields an OBO-ready access token (§3b step 1, codex MED)
    // — an ID token can NOT be an OBO subject. Refusing at START (not silently proceeding without it) means a
    // mis-configured deployment fails loudly here rather than issuing sessions that a later OBO wave can't use.
    if (!personal && !this.cfg.apiScope()) {
      throw new OidcError('oidc-disabled', 'SSO is not fully configured (AUTH_SSO_API_SCOPE required for an OBO-ready token)');
    }
    const state = generateState();
    const nonce = generateNonce();
    const pkceVerifier = generateCodeVerifier();
    const authorizeUrl = buildAuthorizeUrl({
      authority: c.authority,
      clientId: c.clientId,
      redirectUri: c.redirectUri,
      scopes: c.scopes,
      state,
      nonce,
      codeChallenge: codeChallengeS256(pkceVerifier),
    });
    return { authorizeUrl, pending: { state, nonce, pkceVerifier, createdAt: Date.now(), ...(personal ? { personal: true } : {}) } };
  }

  /**
   * Complete the callback. `pending` is the state read from the session (undefined when there is none). ANY failure
   * throws a typed `OidcError` and issues NO session (the controller maps the code → an HTTP status + a clean
   * redirect, and NEVER writes the session on a throw).
   */
  async handleCallback(input: {
    code: string | undefined;
    state: string | undefined;
    pending: PendingOidcState | undefined;
    now?: number;
  }): Promise<OidcCallbackResult> {
    const c = this.cfg.config();
    if (input.pending?.personal) {
      if (!this.cfg.personalSignInEnabled()) throw new OidcError('oidc-disabled', 'Individual Microsoft sign-in is disabled');
      c.enabled = true;
      c.authority = 'https://login.microsoftonline.com/common';
    }
    if (!c.enabled) throw new OidcError('oidc-disabled', 'SSO is disabled on this deployment');

    const nowMs = input.now ?? Date.now();

    // 1) state — must exist in the session AND match the callback (CSRF/replay, T5). Constant-effort compare.
    if (!input.pending) throw new OidcError('oidc-state-invalid', 'no pending SSO login for this session');
    if (nowMs - input.pending.createdAt > PENDING_TTL_MS) {
      throw new OidcError('oidc-state-invalid', 'the SSO login request has expired — start again');
    }
    if (!input.state || !this.constantTimeEquals(input.state, input.pending.state)) {
      throw new OidcError('oidc-state-invalid', 'SSO state mismatch');
    }
    if (!input.code) throw new OidcError('oidc-code-invalid', 'missing authorization code');

    // 2) exchange the code + PKCE verifier for tokens (mocked seam — never live Entra in W3 tests). A replayed code
    //    is rejected by the provider (`oidc-code-invalid`); a bad/expired code the same.
    const tokens = await this.exchange(input.code, input.pending.pkceVerifier, c);

    // The exchange MUST yield a BACKEND-API access token (§3b step 1, codex MED) — the OBO subject a later wave needs
    // (an ID token can NOT be an OBO subject). A token set WITHOUT it means the API scope wasn't granted/consented;
    // refuse rather than issue a session the OBO wave can't build on. (W3 does not USE the token; it requires its
    // presence so the flow is provably OBO-ready.)
    if (!input.pending.personal && !tokens.accessToken) {
      throw new OidcError('oidc-token-invalid', 'the token exchange did not return a backend-API access token (OBO scope not granted)');
    }

    // 3) validate the ID token: signature (JWKS) + iss + aud + nonce + exp (T5). Throws oidc-token/nonce-invalid.
    const jwks = await this.jwks(c.authority);
    const identity = verifyIdToken({
      idToken: tokens.idToken,
      jwks,
      expectedClientId: c.clientId,
      expectedIssuerTemplate: this.cfg.issuerTemplate(),
      expectedNonce: input.pending.nonce,
      now: input.now ? Math.floor(input.now / 1000) : undefined,
    });

    // Only inspect MFA evidence AFTER signature/issuer/audience/nonce validation, for BOTH sign-in profiles.
    const claims = JSON.parse(Buffer.from(tokens.idToken.split('.')[1], 'base64url').toString('utf8')) as { amr?: unknown };
    const mfaVerified = Array.isArray(claims.amr) && claims.amr.includes('mfa');
    if (process.env.REQUIRE_2FA === 'true' && !mfaVerified) throw new OidcError('oidc-mfa-required', 'Microsoft multi-factor authentication is required');
    if (input.pending.personal) {
      return { principal: await this.mapper.resolvePersonal(identity), personal: true, mfaVerified };
    }

    // 4) tenant pin (multi-tenant, T3/T5): the token `tid` must be on the per-org allow-list AND map to an org.
    const tenant = resolveTenant(identity.tid, c.tenantAllowList);

    // 5) identity mapping → app user + org + role (existing (tid,oid) link / JIT / deny). NEVER an email auto-link.
    const principal = await this.mapper.resolve(identity, tenant);

    // The backend-API access token is the OBO SUBJECT (§3b step 1 / §3d, W4): returned to the controller ONLY so it
    // can capture it into the in-memory, session-bound OBO cache (never persisted, never sent to the browser, §4.4).
    // W3 does not consume it; W4's OBO exchange does. The expiry caps the cache TTL (default to a short window if the
    // provider omitted `expires_in`). The token itself is opaque here and never logged (§5.3).
    const expiresAt = nowMs + (tokens.expiresIn ? tokens.expiresIn * 1000 : 5 * 60 * 1000);
    const oboSubject: OboSubjectMaterial = { accessToken: tokens.accessToken!, expiresAt, tid: identity.tid, oid: identity.oid };

    return { principal, oboSubject, mfaVerified };
  }

  private async exchange(code: string, codeVerifier: string, c: ReturnType<SsoConfigService['config']>) {
    try {
      return await this.provider.exchangeCode({
        code,
        codeVerifier,
        redirectUri: c.redirectUri,
        clientId: c.clientId,
        authority: c.authority,
      });
    } catch (err) {
      if (err instanceof OidcError) throw err; // a typed provider refusal (e.g. replayed code) passes through
      // A transport/unknown failure degrades to a sanitized category — never a raw SDK/token string (§3.7/§5.3).
      this.logger.warn(`SSO token exchange failed: ${(err as Error)?.name ?? 'unknown'}`);
      throw new OidcError('oidc-provider-unavailable', 'the identity provider was unavailable — try again');
    }
  }

  private async jwks(authority: string) {
    try {
      return await this.provider.getJwks(authority);
    } catch (err) {
      this.logger.warn(`SSO JWKS fetch failed: ${(err as Error)?.name ?? 'unknown'}`);
      throw new OidcError('oidc-provider-unavailable', 'the identity provider was unavailable — try again');
    }
  }

  /** Constant-time string compare for the `state` value (never early-return a match/length, §5.2). */
  private constantTimeEquals(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }
}
