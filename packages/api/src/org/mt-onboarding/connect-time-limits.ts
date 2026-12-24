/**
 * PURE (§3.6) — every time limit in the Microsoft connect flow, in ONE place, with the parent each must fit inside.
 *
 * WHY THIS FILE EXISTS (audit P2/H2, 2026-10-04). The limits used to be chosen one file at a time: 10 minutes for a
 * Microsoft-connection sign-in, 15 for each express leg, 20 for the routing row and the second administrator's
 * session, 60 for a whole setup, 8 hours for a kept connection and 24 hours for an administrator link. Nothing said
 * how they related, and the link (24 h) outlived the setup it belonged to (60 min): an administrator who opened it
 * after an hour spent the one-time link and a Microsoft sign-in, and was then refused. A limit is only meaningful
 * relative to the thing that has to still exist when it is used, so the relation is stated here and tested.
 *
 * BOUNDARY: this module holds the windows a PERSON has to finish a step in. Operational timings are deliberately
 * outside it — network timeouts, write leases (120 s), refresh leases (30 s), job intervals, token skew — because
 * they bound machine work, not human work, and none of them is a parent or child of these windows.
 */
export const CONNECT_LIMITS = {
  /** One Microsoft-connection sign-in round trip (state, nonce and PKCE verifier held in memory). */
  interactivePendingMs: 10 * 60_000,
  /** How long a Microsoft connection (and its delegated Azure token) is kept for the signed-in user. */
  interactiveRetentionMs: 8 * 3_600_000,
  /** One express authorization-code leg: how long Microsoft's answer stays acceptable. */
  expressCodeLegMs: 15 * 60_000,
  /** One express admin-consent leg. */
  expressConsentLegMs: 15 * 60_000,
  /** The retired implicit sign-in leg (legacy v1 attempts only). */
  expressLegacySigninLegMs: 15 * 60_000,
  /** The routing row that maps a returning `state` back to its setup; must outlive either leg. */
  oauthStateRowMs: 20 * 60_000,
  /** The second administrator's browser session after redeeming a link. */
  guestSessionMs: 20 * 60_000,
  /** A setup's working window: the period during which it may hold a delegated Azure token. */
  expressSetupWindowMs: 60 * 60_000,
  /** An administrator link. A setup that issues one is held open (without any token) until the link expires. */
  handoffLinkMs: 24 * 3_600_000,
} as const;

export type ConnectLimit = keyof typeof CONNECT_LIMITS;

/**
 * [child, parent, why] — the child must be no longer than the parent, or a step can be started that its parent can
 * no longer finish. The handoff link is NOT listed against the setup window: issuing a link moves the setup's expiry
 * to the link's expiry instead (see `express-connect.service.ts` `handoff`), which is the relation that matters.
 */
export const CONNECT_LIMIT_PARENTS: ReadonlyArray<readonly [ConnectLimit, ConnectLimit, string]> = [
  ['expressCodeLegMs', 'oauthStateRowMs', 'a Microsoft answer must find its routing row'],
  ['expressConsentLegMs', 'oauthStateRowMs', 'an approval answer must find its routing row'],
  ['expressLegacySigninLegMs', 'oauthStateRowMs', 'a legacy sign-in answer must find its routing row'],
  ['oauthStateRowMs', 'expressSetupWindowMs', 'a routed answer must find its setup still open'],
  ['guestSessionMs', 'expressSetupWindowMs', 'the second administrator works inside the window given at redeem'],
  ['interactivePendingMs', 'interactiveRetentionMs', 'a sign-in must finish before its connection could expire'],
  ['expressSetupWindowMs', 'handoffLinkMs', 'a link must not expire before the window it would open'],
];

/** The pairs whose child is longer than its parent. Empty means the limits agree. */
export function connectLimitViolations(limits: Record<ConnectLimit, number> = CONNECT_LIMITS): string[] {
  return CONNECT_LIMIT_PARENTS
    .filter(([child, parent]) => !(Number.isFinite(limits[child]) && limits[child] > 0 && limits[child] <= limits[parent]))
    .map(([child, parent, why]) => `${child} (${limits[child]}) must be > 0 and ≤ ${parent} (${limits[parent]}): ${why}`);
}
