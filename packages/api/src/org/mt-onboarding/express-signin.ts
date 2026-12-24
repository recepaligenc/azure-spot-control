import { randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * PURE (§3.6) — the SIGN-IN leg that discovers which directory a customer administers, so nobody has to be asked
 * for a value they cannot know.
 *
 * WHY THIS EXISTS, measured rather than reasoned. Neither admin-consent form we can build unaided reaches a
 * personal-account signer: `/organizations` searches work/school directories only and answers "that address isn't
 * in our system", while `/common` is refused outright on admin consent (`AADSTS9002328`). The only remaining form
 * names a directory — and the customer is exactly the person who does not know their directory id. (That is a fact
 * about these ENDPOINTS, not about the account: such a person may well administer a directory, and Microsoft
 * recommends a tenant-specific URL for exactly that case. We have no way to learn the directory here without
 * asking. Corrected 2026-08-25, `express-msa-boundary-overdeclared`.) Both workarounds offered before this
 * (type your `#EXT#` UPN, type your `.onmicrosoft.com` domain) failed the same test: they hand our problem to the
 * user.
 *
 * ORDINARY SIGN-IN HAS NO SUCH LIMIT. `/common` accepts personal Microsoft accounts for authentication — it is only
 * ADMIN CONSENT that refuses it. So the order changes: sign in first, read `tid` from the identity token, then send
 * the customer to admin consent for THAT directory. The customer clicks and signs in as they always do; the
 * directory is learned, never requested.
 *
 * NOTHING IS PINNED IN THE PRODUCT. The directory comes from the customer's own sign-in, which is precisely what a
 * multi-tenant product requires — a URL carrying a directory would work for exactly one customer.
 *
 * WHY `response_type=id_token` AND NOT AN AUTHORIZATION CODE: we want ONE fact, the tenant id, and an identity
 * token carries it signed. Exchanging a code would require holding a client secret and would obtain an access token
 * we have no use for — more custody, more blast radius, for nothing. The token is delivered by `form_post` so it
 * never lands in a URL, a browser history entry, or a proxy log.
 */

// One rule for what a directory reference may be — shared with the consent builder rather than re-implemented.
import { isTenantRef } from './express-consent';
import { CONNECT_LIMITS } from './connect-time-limits';

/** The anti-CSRF `state` for the sign-in leg. Same role as the consent leg's, and just as single-use. */
export const newSigninState = (): string => randomBytes(32).toString('base64url');

/** The replay guard bound into the identity token. Entra echoes it in `nonce`; a token without ours is not ours. */
export const newSigninNonce = (): string => randomBytes(32).toString('base64url');

/** How long a sign-in request stays answerable. */
export const SIGNIN_STATE_TTL_MS = CONNECT_LIMITS.expressLegacySigninLegMs;

/**
 * Microsoft's fixed pseudo-directory for PERSONAL accounts.
 *
 * It is not an organisation and cannot be consented to: it IS what `/consumers` refers to, and admin consent
 * refuses it by name. A token carrying this `tid` means "this person signed in as themselves", not "this person
 * signed in as an administrator of somewhere" — and building a consent URL from it produces the exact
 * `AADSTS9002328` Entra returned on 2026-08-09.
 */
export const MSA_CONSUMERS_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

/** Is this the personal-account pseudo-directory rather than a real organisation? */
export const isPersonalAccountTenant = (tid: string): boolean =>
  tid.trim().toLowerCase() === MSA_CONSUMERS_TENANT;

export interface SigninUrlInput {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  /**
   * The directory to sign in AT, when it is already known — a GUID or a verified domain, the same reference
   * `buildConsentUrl` accepts. Absent means `/organizations`, which cannot look up a personal Microsoft account.
   */
  tenantId?: string;
}

/**
 * Build the sign-in URL.
 *
 * TWO AUTHORITIES, and which one is used depends on whether we already know the directory.
 *
 * **`/organizations`** (no `tenantId`) — work or school accounts only. Letting a personal account sign in at
 * `/common` instead only delays the same refusal until after the customer has done the work: the `tid` it returns
 * is Microsoft's shared personal-accounts pseudo-directory, and admin consent refuses that by name.
 *
 * **The directory itself** (`tenantId` given) — added 2026-08-30, because `/organizations` is what shuts personal
 * Microsoft accounts out, and Microsoft's own admin-consent guidance says so in as many words: personal accounts
 * can consent *"except in the context of a tenant… to ensure best compatibility with personal accounts that manage
 * tenants, **use the tenant ID**"*. An MSA that signed up for Azure is the Global Administrator of the directory
 * Microsoft created for it, so the barrier was never authority — it was that `/organizations` cannot LOOK UP a raw
 * MSA address, so Microsoft answers "we could not find an account with that username" and the customer never
 * reaches us at all.
 *
 * This does not by itself let a first-time personal-account customer in: something still has to supply the
 * directory without asking them to read a GUID out of a portal. What it does is remove the barrier from the one
 * step that had no way around it, so every candidate answer to that question has a door to arrive at.
 */
export function buildSigninUrl(input: SigninUrlInput): string {
  const missing = (['clientId', 'redirectUri', 'state', 'nonce'] as const).filter((k) => !input[k]?.trim());
  if (missing.length) throw new Error(`cannot build a sign-in URL — missing: ${missing.join(', ')}`);
  if (!/^https:\/\//i.test(input.redirectUri)) throw new Error('redirectUri must be https');

  const q = new URLSearchParams({
    client_id: input.clientId,
    response_type: 'id_token',
    redirect_uri: input.redirectUri,
    // `openid` alone is enough to be told who signed in and where. Asking for more would be asking for access we
    // have no use for at this step.
    scope: 'openid profile',
    // POST the token to our redirect instead of putting it in a URL fragment — out of history, out of logs.
    response_mode: 'form_post',
    state: input.state,
    nonce: input.nonce,
    // Always offer the account picker: a browser already signed in as a personal account would otherwise sail
    // through silently and hand us the same useless directory again.
    prompt: 'select_account',
  });
  /**
   * `/common` REMAINS UNAVAILABLE, and that is unchanged: it accepts a personal account and then dead-ends at
   * admin consent, because the `tid` it returns is the shared consumer pseudo-directory. A knob whose only
   * reachable effect is a later, more expensive failure is not a choice worth offering.
   *
   * The tenant, when we have one, becomes a URL PATH SEGMENT — so it is validated the same way `buildConsentUrl`
   * validates its own, and anything that could escape the segment is REFUSED rather than encoded away (§5.1). The
   * two builders now share one rule for what a directory reference may be, rather than each having its own.
   */
  const authority = input.tenantId?.trim();
  if (authority !== undefined && authority !== '' && !isTenantRef(authority)) {
    throw new Error('tenantId must be a GUID or a verified domain name');
  }
  return `https://login.microsoftonline.com/${authority || 'organizations'}/oauth2/v2.0/authorize?${q.toString()}`;
}

/** What Entra posts back. Attacker-supplyable until checked. */
export interface SigninCallbackParams {
  id_token?: string;
  state?: string;
  error?: string;
  error_description?: string;
}

export type SigninStateVerdict =
  | { ok: true }
  | { ok: false; reason: 'state-missing' | 'state-mismatch' | 'state-expired' | 'state-consumed' | 'error-returned' };

export interface PendingSignin {
  state: string;
  nonce: string;
  issuedAtMs: number;
  consumedAt: Date | null;
}

/**
 * Check the callback belongs to a sign-in WE started — before the token is even looked at.
 *
 * Deliberately separate from token validation, and deliberately first: an identity token is a stranger's input
 * until something ties it to a request we made. Verifying a signature on an unsolicited token would still leave us
 * accepting a token somebody else obtained.
 */
export function verifySigninState(
  pending: PendingSignin | null,
  params: SigninCallbackParams,
  nowMs: number,
): SigninStateVerdict {
  if (!params.state) return { ok: false, reason: 'state-missing' };
  if (!pending) return { ok: false, reason: 'state-mismatch' };
  if (!constantTimeEquals(pending.state, params.state)) return { ok: false, reason: 'state-mismatch' };
  if (pending.consumedAt) return { ok: false, reason: 'state-consumed' };
  if (nowMs - pending.issuedAtMs > SIGNIN_STATE_TTL_MS) return { ok: false, reason: 'state-expired' };
  // Entra reports a failed/cancelled sign-in here too; it is an answer, not a token we should look for.
  if (params.error || !params.id_token) return { ok: false, reason: 'error-returned' };
  return { ok: true };
}

/** Constant-time compare — `state` is the anti-CSRF secret. */
function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
