import 'express-session';

declare module 'express-session' {
  interface SessionData {
    userId?: string;
    username?: string;
    role?: string;
    /** epoch ms of login — used to enforce an absolute session lifetime. */
    createdAt?: number;
    /** epoch ms when full authentication completed (incl. 2FA when required). Absent = single-factor only. */
    twoFactorVerifiedAt?: number;
    activeOrgId?: string;
    /** How this session was issued (decision D14). Lets the guard refuse the sessions of a sign-in method that has
     *  since been turned off — which an opaque cookie alone cannot distinguish. Absent on sessions issued before it. */
    authSource?: import('../auth/oidc/personal-sign-in').SessionAuthSource;
    /** Password verified, awaiting the email-OTP 2nd factor. userId is NOT set until the code is verified. */
    pendingOtp?: {
      userId: string;
      username: string;
      role: string;
      codeHash: string;
      expiresAt: string; // ISO (session store serializes to JSON)
      attempts: number;
    };
    /**
     * W3 SSO — the transient anti-forgery state for the OIDC auth-code+PKCE flow (AUTH-ARCHITECTURE §4.3), minted at
     * /auth/oidc/start and bound to THIS pre-auth session. Single-use (deleted on callback), short-TTL. The PKCE
     * verifier NEVER leaves the server (§3b/§4.3) — it lives here and is sent to Entra /token only server-side.
     */
    pendingOidc?: {
      state: string;
      nonce: string;
      pkceVerifier: string;
      createdAt: number; // epoch ms — TTL enforced at callback
    };
  }
}
