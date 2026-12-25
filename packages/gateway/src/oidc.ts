/**
 * The OIDC seam (§3.6 small named seam): a narrow port the session routes use, with the REAL Keycloak-backed
 * implementation (openid-client v5 — discovery, PKCE code exchange, back-channel logout-token verify) and a
 * deterministic MOCK for dev/tests (GATEWAY_MOCK_IDP — never production, enforced in config).
 * Tokens NEVER leave this module to a client; the routes only see verified CLAIMS.
 */
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { Issuer, generators, type Client } from 'openid-client';
import type { AuthStrengthV1, IdpIdentityV1 } from '@idlezero/contracts';

/** The non-secret result of a verified login — everything the BFF session stores. */
export interface VerifiedLogin {
  idp: IdpIdentityV1;
  /** KC-verified unique username (`preferred_username`) — the JIT-provision key alongside (iss,sub). */
  username?: string;
  email?: string;
  displayName?: string;
  authStrength: AuthStrengthV1;
  /** Keycloak session id (`sid` claim) — the back-channel-logout join key. */
  kcSid?: string;
  /** Opaque hint for RP-initiated logout (id_token_hint) — held server-side only. */
  idTokenHint?: string;
  /** Access-token expiry (epoch seconds) — the REVOCATION HORIZON (§3.1): past it the gateway must refresh
   *  against Keycloak before minting another context, so a disabled/deleted user dies within the token TTL. */
  accessExpiresAt?: number;
  /** Refresh token — held SERVER-SIDE only (session store). PLAN debt: encrypt-at-rest beyond store defaults. */
  refreshToken?: string;
}

export interface StartLogin {
  url: string;
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface OidcPort {
  startLogin(redirectUri: string): Promise<StartLogin>;
  /** Exchange the callback and return VERIFIED claims; throws on any state/nonce/PKCE/signature mismatch. */
  completeLogin(callbackUrl: URL, expected: { state: string; nonce: string; codeVerifier: string }, redirectUri: string): Promise<VerifiedLogin>;
  /** RP-initiated logout URL (null when the IdP has no end-session endpoint). */
  endSessionUrl(idTokenHint: string | undefined, postLogoutRedirectUri: string): string | null;
  /** Verify a back-channel logout token (§3.1) and return its `sid`; throws when invalid. */
  verifyBackchannelLogout(logoutToken: string): Promise<{ sid?: string; idp?: IdpIdentityV1 }>;
  /** Refresh the IdP session (revocation check) — throws when the IdP refuses (disabled user, revoked session). */
  refresh(refreshToken: string): Promise<{ accessExpiresAt?: number; refreshToken?: string }>;
}

/** Map verified token claims to the §4a auth strength — `acr`/`amr` carry the OTP fact from Keycloak. */
export function authStrengthFrom(claims: { acr?: unknown; amr?: unknown }): AuthStrengthV1 {
  const amr = Array.isArray(claims.amr) ? (claims.amr as string[]) : [];
  if (amr.includes('otp') || amr.includes('mfa') || amr.includes('totp')) return 'pwd+2fa';
  // Keycloak signals its "2nd-factor happened" level via acr — "1" (or "0") is password-only in the default
  // LoA mapping; any higher/other explicit value is treated as a completed second factor.
  if (typeof claims.acr === 'string' && claims.acr !== '0' && claims.acr !== '1') return 'pwd+2fa';
  return 'pwd';
}

export class KeycloakOidc implements OidcPort {
  private constructor(
    private readonly client: Client,
    private readonly issuer: string,
    private readonly clientId: string,
    private readonly jwks: ReturnType<typeof createRemoteJWKSet>,
    private readonly endSessionEndpoint?: string,
  ) {}

  static async discover(issuerUrl: string, clientId: string, clientSecret: string): Promise<KeycloakOidc> {
    const issuer = await Issuer.discover(issuerUrl);
    const jwksUri = issuer.metadata.jwks_uri;
    if (!jwksUri) throw new Error('oidc: issuer metadata has no jwks_uri');
    const client = new issuer.Client({
      client_id: clientId,
      client_secret: clientSecret,
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
    });
    return new KeycloakOidc(client, issuerUrl, clientId, createRemoteJWKSet(new URL(jwksUri)), issuer.metadata.end_session_endpoint);
  }

  async startLogin(redirectUri: string): Promise<StartLogin> {
    const codeVerifier = generators.codeVerifier();
    const state = generators.state();
    const nonce = generators.nonce();
    const url = this.client.authorizationUrl({
      redirect_uri: redirectUri,
      scope: 'openid profile email',
      state,
      nonce,
      code_challenge: generators.codeChallenge(codeVerifier),
      code_challenge_method: 'S256',
    });
    return { url, state, nonce, codeVerifier };
  }

  async completeLogin(
    callbackUrl: URL,
    expected: { state: string; nonce: string; codeVerifier: string },
    redirectUri: string,
  ): Promise<VerifiedLogin> {
    const params = Object.fromEntries(callbackUrl.searchParams.entries());
    const tokens = await this.client.callback(redirectUri, params, {
      state: expected.state,
      nonce: expected.nonce,
      code_verifier: expected.codeVerifier,
    });
    const claims = tokens.claims();
    return {
      idp: { iss: claims.iss, sub: claims.sub },
      username: typeof claims.preferred_username === 'string' ? claims.preferred_username : undefined,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      displayName: typeof claims.name === 'string' ? claims.name : undefined,
      authStrength: authStrengthFrom(claims as { acr?: unknown; amr?: unknown }),
      kcSid: typeof claims.sid === 'string' ? claims.sid : undefined,
      idTokenHint: tokens.id_token,
      accessExpiresAt: tokens.expires_at,
      refreshToken: tokens.refresh_token,
    };
  }

  async refresh(refreshToken: string): Promise<{ accessExpiresAt?: number; refreshToken?: string }> {
    const tokens = await this.client.refresh(refreshToken);
    return { accessExpiresAt: tokens.expires_at, refreshToken: tokens.refresh_token ?? refreshToken };
  }

  endSessionUrl(idTokenHint: string | undefined, postLogoutRedirectUri: string): string | null {
    if (!this.endSessionEndpoint) return null;
    const u = new URL(this.endSessionEndpoint);
    if (idTokenHint) u.searchParams.set('id_token_hint', idTokenHint);
    u.searchParams.set('post_logout_redirect_uri', postLogoutRedirectUri);
    u.searchParams.set('client_id', this.clientId);
    return u.href;
  }

  async verifyBackchannelLogout(logoutToken: string): Promise<{ sid?: string; idp?: IdpIdentityV1 }> {
    // OIDC Back-Channel Logout 1.0: a JWS with events["http://schemas.openid.net/event/backchannel-logout"],
    // iss/aud pinned, and sid and/or sub. MUST reject a token carrying a nonce (replay of an ID token).
    const { payload } = await jwtVerify(logoutToken, this.jwks, { issuer: this.issuer, audience: this.clientId });
    const events = payload.events as Record<string, unknown> | undefined;
    if (!events || !('http://schemas.openid.net/event/backchannel-logout' in events)) {
      throw new Error('backchannel-logout: missing logout event claim');
    }
    if ('nonce' in payload) throw new Error('backchannel-logout: nonce present (ID-token replay refused)');
    if (typeof payload.sid !== 'string' && typeof payload.sub !== 'string') {
      throw new Error('backchannel-logout: neither sid nor sub present');
    }
    return {
      sid: typeof payload.sid === 'string' ? payload.sid : undefined,
      idp: typeof payload.sub === 'string' ? { iss: payload.iss as string, sub: payload.sub } : undefined,
    };
  }
}
