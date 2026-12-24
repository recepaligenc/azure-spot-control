/**
 * Whether a person may SIGN IN to the app with a personal Microsoft account — the ONE rule (decision D14, 2026-09-22).
 *
 * A PURE function with no dependency injection, on purpose. Two very different places need this answer: the sign-in
 * flow (which has the SSO config service) and the API's session guard (which is re-instantiated in every module and
 * must not grow a new constructor dependency — this repository has shipped a whole app that would not boot, four
 * times, from exactly that). A pure function reaches both without either copy drifting from the other.
 *
 * DEFAULT OFF. Until D14 the sign-in rode `AZURE_INTERACTIVE_ENABLED` — the flag that also enables *Connect Microsoft*,
 * the cloud-account connection — so it could not be removed without taking the connection with it. A personal
 * Microsoft sign-in never links to an existing user (the identity mapper refuses to link by email, the anti-takeover
 * rule), so each one became a NEW user with a NEW empty workspace: one person split in two. The owner removed it.
 *
 * Only an explicit `true`/`1` turns it on. A typo, "yes" or " TRUE " stays off, because a sign-in path that opens on
 * an ambiguous value is a sign-in path nobody decided to open.
 */
export function personalSignInEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.AUTH_PERSONAL_SIGNIN_ENABLED;
  return v === 'true' || v === '1';
}

/**
 * How a session came to exist. Recorded at issuance so a later rule can act on the SOURCE of a session — which an
 * opaque cookie cannot tell anyone. Without it, turning a sign-in method off would leave every session that method
 * already issued working until it expired, because nothing could tell those sessions apart from the others.
 */
export type SessionAuthSource = 'password' | 'personal-microsoft' | 'corporate-oidc';
