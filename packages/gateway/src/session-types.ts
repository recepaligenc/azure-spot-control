/**
 * BFF session shape (server-side ONLY — the browser holds an opaque httpOnly cookie; no token, verifier or
 * IdP material ever crosses to the SPA, §3.1). The in-flight OIDC fields live only between /session/login and
 * /session/callback and are cleared by the post-login session REGENERATION (fixation defense).
 */
import 'express-session';
import type { AuthStrengthV1, IdpIdentityV1 } from '@idlezero/contracts';

declare module 'express-session' {
  interface SessionData {
    // authenticated state
    userId?: string;
    idp?: IdpIdentityV1;
    email?: string;
    displayName?: string;
    /** Keycloak `preferred_username` — a human display handle (mutable; never an authz/join key). */
    username?: string;
    authStrength?: AuthStrengthV1;
    activeOrgId?: string;
    createdAt?: number;
    /** Keycloak `sid` — the back-channel-logout join key (held server-side only). */
    kcSid?: string;
    /** RP-initiated-logout hint — held server-side only, never sent to the SPA. */
    idTokenHint?: string;
    /** Access-token expiry (epoch s) — past it /api requests refresh against the IdP first (revocation, §3.1). */
    accessExpiresAt?: number;
    /** Refresh token — server-side only. */
    refreshToken?: string;
    // in-flight OIDC login (cleared on completion)
    oidcState?: string;
    oidcNonce?: string;
    oidcVerifier?: string;
  }
}
